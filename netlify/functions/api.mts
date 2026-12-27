import { PDFDocument } from "pdf-lib";
// Rainbow Sports Billing — secure shared API (Netlify Functions + Netlify Database + Netlify Blobs)
import type { Config } from "@netlify/functions";
import { getDatabase } from "@netlify/database";
import { getStore } from "@netlify/blobs";
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";

const db = getDatabase();
const files = () => getStore({ name: "bill-attachments", consistency: "strong" });

const SESSION_COOKIE = "rs_session";
const SESSION_DAYS = 30;
const MAX_JSON = 5 * 1024 * 1024;
const MAX_FILE = 4 * 1024 * 1024;
const MAX_FILES_PER_BILL = 30;
const MAX_BILL_BYTES = 512 * 1024;
const WRITE_LOCK = 72421; // serialises writes: invoice numbers, rack checks, change order
const RACK_CAPACITY = 50;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_MIME = /^(image\/(jpeg|png|webp)|audio\/[a-z0-9.+-]+|text\/csv|application\/(vnd\.ms-excel|vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet|octet-stream))$/i;

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

type Staff = { id: number; name: string; mobile: string; role: "admin" | "staff" };
type Client = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }>; release: () => void };

// ---------- helpers ----------
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });

const q = (text: string, params: unknown[] = []) => db.pool.query(text, params) as Promise<{ rows: any[] }>;

async function transaction<T>(work: (c: Client) => Promise<T>): Promise<T> {
  const client = (await db.pool.connect()) as unknown as Client;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [WRITE_LOCK]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function normaliseMobile(value: unknown): string {
  let digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (!/^\d{10}$/.test(digits)) throw new HttpError(400, "Enter a valid 10-digit mobile number.");
  return digits;
}

function checkPassword(password: unknown): string {
  const value = String(password ?? "");
  if (value.length < 8 || value.length > 128) throw new HttpError(400, "Password must be 8 to 128 characters.");
  return value;
}

function checkName(name: unknown): string {
  const value = String(name ?? "").trim();
  if (!value || value.length > 80) throw new HttpError(400, "Enter the staff member's name.");
  return value;
}

function scrypt(password: string, salt: Buffer, N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCb(password, salt, 64, { N, r, p, maxmem: 64 * 1024 * 1024 }, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 16384, 8, 1);
  return `scrypt$16384$8$1$${salt.toString("base64")}$${key.toString("base64")}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, N, r, p, salt, hash] = stored.split("$");
  if (scheme !== "scrypt") return false;
  const expected = Buffer.from(hash, "base64");
  const actual = await scrypt(password, Buffer.from(salt, "base64"), Number(N), Number(r), Number(p));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

const DUMMY_HASH = hashPassword(randomBytes(12).toString("hex"));
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function cookieValue(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") || "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

function sessionCookie(token: string, maxAge: number) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

async function currentStaff(req: Request): Promise<Staff | null> {
  const token = cookieValue(req, SESSION_COOKIE);
  if (!token || !/^[A-Za-z0-9_-]{30,100}$/.test(token)) return null;
  const { rows } = await q(
    `SELECT s.id, s.name, s.mobile, s.role FROM sessions x JOIN staff s ON s.id = x.staff_id
     WHERE x.token_hash = $1 AND x.expires_at > NOW() AND s.active`,
    [sha256(token)],
  );
  return rows[0] || null;
}

async function requireStaff(req: Request): Promise<Staff> {
  const staff = await currentStaff(req);
  if (!staff) throw new HttpError(401, "Please sign in again.");
  return staff;
}

async function requireAdmin(req: Request): Promise<Staff> {
  const staff = await requireStaff(req);
  if (staff.role !== "admin") throw new HttpError(400, "Only an admin can manage staff.");
  return staff;
}

async function readJson(req: Request): Promise<any> {
  const length = Number(req.headers.get("content-length") || 0);
  if (length > MAX_JSON) throw new HttpError(413, "Request is too large.");
  const text = await req.text();
  if (text.length > MAX_JSON) throw new HttpError(413, "Request is too large.");
  try {
    return JSON.parse(text || "{}");
  } catch {
    throw new HttpError(400, "Invalid request data.");
  }
}

async function createSession(staffId: number) {
  const token = randomBytes(32).toString("base64url");
  await q(`DELETE FROM sessions WHERE expires_at < NOW()`);
  await q(`INSERT INTO sessions (token_hash, staff_id, expires_at) VALUES ($1, $2, NOW() + ($3 || ' days')::interval)`, [
    sha256(token),
    staffId,
    String(SESSION_DAYS),
  ]);
  return sessionCookie(token, SESSION_DAYS * 86400);
}

// ---------- bills ----------
const prefixFor = (type: string) => (type === "quotation" ? "Q" : "RS");

function normalizeFulfillment(bill: any, previous?: any) {
  if (bill.type === "quotation") {
    delete bill.rackNo;
    delete bill.lastRackNo;
    delete bill.cutCompleted;
    bill.status = "Quotation";
    bill.orderCategory = bill.orderCategory === "single" ? "single" : "team";
    bill.deliveredby = "";
    bill.stages = [];
    bill.payments = [];
    bill.redeemed = 0;
  } else if (bill.type === "direct" || bill.orderCategory === "shop") {
    delete bill.rackNo;
    delete bill.lastRackNo;
    bill.status = "Shop Sale";
  } else if (bill.type === "order" && bill.status === "Delivered") {
    // Release the physical rack but keep the last assignment for invoice history.
    // The previous record also covers older clients that omit lastRackNo on delivery.
    const previousDeliveredRack = previous?.status === "Delivered" ? rackSlot(previous.lastRackNo) : 0;
    const historicRack = previousDeliveredRack || rackSlot(bill.rackNo) || rackSlot(bill.lastRackNo)
      || rackSlot(previous?.rackNo) || rackSlot(previous?.lastRackNo);
    if (historicRack) bill.lastRackNo = String(historicRack);
    else delete bill.lastRackNo;
    delete bill.rackNo;
  }
}

function rackSlot(value: unknown): number {
  const match = /^(?:(?:rack|r)\s*[-#]?\s*)?(\d+)$/i.exec(String(value ?? "").trim());
  const number = match ? Number(match[1]) : 0;
  return number >= 1 && number <= RACK_CAPACITY ? number : 0;
}

function cleanBill(input: any): any {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new HttpError(400, "Invalid bill data.");
  const bill = { ...input };
  delete bill.sequence;
  delete bill.version;
  if (typeof bill.id !== "string" || !UUID_RE.test(bill.id)) throw new HttpError(400, "Invalid bill ID.");
  bill.id = bill.id.toLowerCase();
  if (!["order", "direct", "quotation"].includes(bill.type)) throw new HttpError(400, "Invalid bill type.");
  if (!Array.isArray(bill.items)) bill.items = [];
  if (!Array.isArray(bill.payments)) bill.payments = [];
  if (!Array.isArray(bill.stages)) bill.stages = [];
  for (const key of ["total", "subtotal", "tax"]) bill[key] = Number(bill[key]) || 0;
  for (const p of bill.payments) {
    if (!p || typeof p !== "object" || !Number.isFinite(Number(p.amount))) throw new HttpError(400, "Invalid payment entry.");
    p.amount = Number(p.amount);
  }
  if (!/^Q-\d+$/.test(String(bill.quotationNo ?? "")) || bill.type !== "order") delete bill.quotationNo;
  normalizeFulfillment(bill);
  if (JSON.stringify(bill).length > MAX_BILL_BYTES) throw new HttpError(413, "This bill is too large to save.");
  return bill;
}

async function nextInvoiceNumber(c: Client, type: string): Promise<string> {
  const prefix = prefixFor(type);
  const numbers = type === "quotation"
    ? "(SELECT no FROM bills UNION ALL SELECT body->>'quotationNo' AS no FROM bills) AS quotation_numbers"
    : "bills";
  const { rows } = await c.query(
    `SELECT COALESCE(MAX((substring(no from $1))::int), 0) AS n FROM ${numbers} WHERE no ~ $2`,
    [`^${prefix}-(\\d+)$`, `^${prefix}-\\d+$`],
  );
  return `${prefix}-${String(Number(rows[0].n) + 1).padStart(4, "0")}`;
}

async function rackTaken(c: Client, bill: any): Promise<boolean> {
  const slot = rackSlot(bill.rackNo);
  if (bill.type !== "order" || bill.orderCategory === "shop" || bill.status === "Delivered" || !slot) return false;
  const { rows } = await c.query(
    `SELECT body->>'rackNo' AS rack FROM bills
     WHERE id <> $1 AND type = 'order' AND COALESCE(body->>'status','') <> 'Delivered'
       AND COALESCE(body->>'orderCategory','') <> 'shop'
       AND COALESCE(body->>'rackNo','') <> ''`,
    [bill.id],
  );
  return rows.some((row) => rackSlot(row.rack) === slot);
}

// Key order independent JSON (Postgres JSONB reorders object keys)
function stable(value: any): string {
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  if (value && typeof value === "object")
    return "{" + Object.keys(value).sort().map((k) => JSON.stringify(k) + ":" + stable(value[k])).join(",") + "}";
  return JSON.stringify(value) ?? "null";
}

const billRow = (row: any) => ({ bill: row.body, version: row.version, sequence: Number(row.sequence) });

async function saveBills(staff: Staff, changes: any[]) {
  if (!Array.isArray(changes) || !changes.length || changes.length > 200) throw new HttpError(400, "Invalid bill changes.");
  return transaction(async (c) => {
    const saved: any[] = [];
    for (const change of changes) {
      const bill = cleanBill(change?.bill);
      const version = change?.version ?? null;
      const { rows } = await c.query(`SELECT body, version, no, type FROM bills WHERE id = $1 FOR UPDATE`, [bill.id]);
      const existing = rows[0];
      if (existing && version === null) {
        // A retried "create" with the same ID keeps the bill already stored.
        const { rows: again } = await c.query(`SELECT body, version, sequence FROM bills WHERE id = $1`, [bill.id]);
        saved.push(billRow(again[0]));
        continue;
      }
      if (!existing && version !== null) throw new HttpError(409, "This bill is no longer available. The list has been refreshed.");
      if (existing) {
        if (Number(version) !== existing.version)
          throw new HttpError(409, `Another staff member just updated ${existing.no}. The latest copy has been loaded — please make your change again.`);
        if (existing.type === "quotation" && bill.type === "order") {
          bill.no = await nextInvoiceNumber(c, "order");
          bill.quotationNo = existing.no;
          bill.orderCategory = bill.orderCategory === "single" ? "single" : "team";
          delete bill.cutCompleted;
          bill.stages = [];
        } else {
          if (bill.type !== existing.type) throw new HttpError(409, "This document type has changed. Reopen it to continue.");
          bill.no = existing.no;
          if (existing.body.quotationNo) bill.quotationNo = existing.body.quotationNo;
          else delete bill.quotationNo;
          if (existing.body.orderCategory === "shop") bill.orderCategory = "shop";
        }
        normalizeFulfillment(bill, existing.body);
        const oldPayments = Array.isArray(existing.body.payments) ? existing.body.payments : [];
        const kept = oldPayments.every((p: any, i: number) => stable(p) === stable(bill.payments[i]));
        if (!kept) throw new HttpError(400, "Existing payment entries cannot be removed or changed.");
      } else {
        delete bill.quotationNo;
        bill.no = await nextInvoiceNumber(c, bill.type);
      }
      if (await rackTaken(c, bill)) throw new HttpError(409, `Rack ${rackSlot(bill.rackNo)} is already occupied by another order. Choose another rack.`);
      const result = existing
        ? await c.query(
            `UPDATE bills
             SET body = $2::jsonb, no = $4, type = $5, version = version + 1,
                 sequence = CASE WHEN type = 'quotation' AND $5 = 'order'
                                 THEN nextval(pg_get_serial_sequence('bills', 'sequence')) ELSE sequence END,
                 change_seq = nextval('change_seq'), updated_by = $3, updated_at = NOW()
             WHERE id = $1 RETURNING body, version, sequence`,
            [bill.id, JSON.stringify(bill), staff.id, bill.no, bill.type],
          )
        : await c.query(
            `INSERT INTO bills (id, no, type, body, created_by, updated_by) VALUES ($1, $2, $3, $4::jsonb, $5, $5)
             RETURNING body, version, sequence`,
            [bill.id, bill.no, bill.type, JSON.stringify(bill), staff.id],
          );
      saved.push(billRow(result.rows[0]));
    }
    return saved;
  });
}

// ---------- backup import with duplicate protection ----------
function legacyId(raw: any): string {
  if (typeof raw?.id === "string" && UUID_RE.test(raw.id)) return raw.id.toLowerCase();
  const h = sha256("rainbow-import:" + String(raw?.id ?? "") + ":" + String(raw?.no ?? "") + ":" + String(raw?.date ?? "") + ":" + String(raw?.customer ?? ""));
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function fingerprint(bill: any): string {
  return JSON.stringify([
    String(bill.customer ?? "").trim().toLowerCase(),
    String(bill.mobile ?? "").replace(/\D/g, "").slice(-10),
    String(bill.date ?? ""),
    Math.round((Number(bill.total) || 0) * 100),
    (Array.isArray(bill.items) ? bill.items : []).map((i: any) => [String(i?.desc ?? "").trim().toLowerCase(), Number(i?.qty) || 0, Number(i?.rate) || 0]),
  ]);
}

async function importBills(staff: Staff, body: any) {
  const incoming = body?.bills;
  if (!Array.isArray(incoming) || incoming.length > 500) throw new HttpError(400, "Send up to 500 bills per import batch.");
  const commit = body?.commit === true;
  const renumber = body?.renumberConflicts === true;
  const report = { added: 0, duplicates: 0, conflicts: 0, renumbered: 0, invalid: 0, racksCleared: 0, addedIds: [] as string[], existingIds: [] as string[], conflictNumbers: [] as string[] };

  const run = async (c: Client) => {
    const seenIds = new Set<string>();
    for (const raw of incoming) {
      let bill: any;
      try {
        bill = cleanBill({ ...raw, id: legacyId(raw) });
      } catch {
        report.invalid++;
        continue;
      }
      if (seenIds.has(bill.id)) {
        report.duplicates++;
        continue;
      }
      seenIds.add(bill.id);
      const { rows: byId } = await c.query(`SELECT 1 FROM bills WHERE id = $1`, [bill.id]);
      if (byId.length) {
        report.duplicates++;
        report.existingIds.push(bill.id);
        continue;
      }
      const givenNo = typeof bill.no === "string" ? bill.no.trim().slice(0, 40) : "";
      const no = bill.type === "quotation" && !/^Q-\d+$/.test(givenNo) ? "" : givenNo;
      if (no) {
        const { rows: byNo } = await c.query(`SELECT body FROM bills WHERE no = $1 OR (body->>'quotationNo') = $1`, [no]);
        if (byNo.length) {
          if (byNo[0].body.type === bill.type && fingerprint(byNo[0].body) === fingerprint(bill)) {
            report.duplicates++;
            continue;
          }
          report.conflicts++;
          report.conflictNumbers.push(no);
          if (!renumber) continue;
          bill.originalNo = no;
          bill.no = await nextInvoiceNumber(c, bill.type);
          report.renumbered++;
        } else bill.no = no;
      } else bill.no = await nextInvoiceNumber(c, bill.type);
      if (await rackTaken(c, bill)) {
        bill.rackNo = "";
        report.racksCleared++;
      }
      await c.query(
        `INSERT INTO bills (id, no, type, body, created_by, updated_by, imported) VALUES ($1, $2, $3, $4::jsonb, $5, $5, TRUE)`,
        [bill.id, bill.no, bill.type, JSON.stringify(bill), staff.id],
      );
      report.added++;
      report.addedIds.push(bill.id);
    }
  };

  // A dry run uses the same rules inside a transaction that is always rolled back.
  await transaction(async (c) => {
    await run(c);
    if (!commit) throw new DryRunDone();
  }).catch((error) => {
    if (!(error instanceof DryRunDone)) throw error;
  });
  return { ...report, committed: commit };
}
class DryRunDone extends Error {}

// ---------- attachments ----------
async function uploadAttachment(staff: Staff, req: Request, url: URL) {
  const id = String(url.searchParams.get("id") || "").toLowerCase();
  const billId = String(url.searchParams.get("bill") || "").toLowerCase();
  const kind = String(url.searchParams.get("kind") || "");
  const name = String(url.searchParams.get("name") || "file").replace(/[\\/\u0000-\u001f]/g, "_").slice(0, 160) || "file";
  if (!UUID_RE.test(id) || !UUID_RE.test(billId) || !["image", "excel", "audio"].includes(kind)) throw new HttpError(400, "Invalid attachment.");
  const { rows: bill } = await q(`SELECT 1 FROM bills WHERE id = $1`, [billId]);
  if (!bill.length) throw new HttpError(404, "Save the bill before adding attachments.");
  const { rows: existing } = await q(`SELECT id FROM attachments WHERE id = $1`, [id]);
  if (existing.length) return json({ ok: true, duplicate: true });
  const { rows: count } = await q(`SELECT COUNT(*)::int AS n FROM attachments WHERE bill_id = $1`, [billId]);
  if (count[0].n >= MAX_FILES_PER_BILL) throw new HttpError(400, `A bill can have up to ${MAX_FILES_PER_BILL} attachments.`);
  if (Number(req.headers.get("content-length") || 0) > MAX_FILE) throw new HttpError(413, "Each attachment must be 4 MB or smaller.");
  const data = await req.arrayBuffer();
  if (!data.byteLength) throw new HttpError(400, "The file is empty.");
  if (data.byteLength > MAX_FILE) throw new HttpError(413, "Each attachment must be 4 MB or smaller.");
  const type = (req.headers.get("content-type") || "").split(";")[0].trim();
  const mime = SAFE_MIME.test(type) ? type : "application/octet-stream";
  await files().set(id, data, { metadata: { billId, mime } });
  await q(
    `INSERT INTO attachments (id, bill_id, name, kind, mime, size, uploaded_by) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING`,
    [id, billId, name, kind, mime, data.byteLength, staff.id],
  );
  return json({ ok: true });
}

// ---------- router ----------

const WA_TEMPLATE_PURPOSES = ["invoice", "ready_pickup", "feedback", "authentication", "other"];
const WA_TEMPLATE_HEADERS = ["none", "text", "document", "image", "video"];
const WA_TEMPLATE_FIELDS = ["unmapped", "customerName", "invoiceNo", "invoiceDate", "totalAmount", "amountPaid", "balanceAmount", "rackNo", "deliveryDate", "pdfLink", "invoicePdf", "otpCode", "customText"];
const WA_INVOICE_VARIABLES = ["customerName","invoiceNo","invoiceDate","totalAmount","amountPaid","balanceAmount"];
const DEFAULT_WA_TEMPLATES = [
  {name:"invoice_update_tamil",language:"ta",purpose:"invoice",header:"document",headerField:"invoicePdf",variables:[...WA_INVOICE_VARIABLES]},
  {name:"invoice_update",language:"en",purpose:"invoice",header:"document",headerField:"invoicePdf",variables:[...WA_INVOICE_VARIABLES]},
  {name:"11_rainbow_shop_visters",language:"ta",purpose:"feedback",header:"text",headerField:"unmapped",variables:[]},
  {name:"otp",language:"en",purpose:"authentication",header:"none",headerField:"unmapped",variables:["otpCode"]}
];
function validateWaTemplates(input: any) {
  if (!Array.isArray(input) || input.length > 50) throw new HttpError(400, "Enter at most 50 template mappings.");
  const seen = new Set();
  return input.map((entry: any) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new HttpError(400, "Invalid template mapping.");
    const name = String(entry.name ?? "").trim();
    const language = String(entry.language ?? "").trim();
    const purpose = String(entry.purpose ?? "");
    const header = String(entry.header ?? "");
    let headerField = String(entry.headerField ?? "unmapped");
    if (!/^[a-z0-9_]{1,100}$/.test(name)) throw new HttpError(400, "Use the exact approved template name (lowercase letters, numbers and underscores).");
    if (!/^[a-z]{2,3}(?:_[A-Z]{2})?$/.test(language)) throw new HttpError(400, "Enter a language code, e.g. ta, en or en_US.");
    if (!WA_TEMPLATE_PURPOSES.includes(purpose) || !WA_TEMPLATE_HEADERS.includes(header) || !WA_TEMPLATE_FIELDS.includes(headerField)) throw new HttpError(400, "Invalid purpose or header.");
    if (!Array.isArray(entry.variables) || entry.variables.length > 20 || entry.variables.some((field: any) => typeof field !== "string" || !WA_TEMPLATE_FIELDS.includes(field))) throw new HttpError(400, "Invalid body variable mapping.");
    if (header === "none") headerField = "unmapped";
    if (purpose !== "authentication" && (headerField === "otpCode" || entry.variables.includes("otpCode"))) throw new HttpError(400, "OTP code is allowed only for authentication templates.");
    const bodyText=String(entry.bodyText??"").trim();
    if(bodyText.length>2000)throw new HttpError(400,"Template body must be 2,000 characters or less.");
    if(purpose==="ready_pickup"){
      if(header!=="none")throw new HttpError(400,"Ready for Pickup currently supports an approved text-only template without a header variable.");
      if(!bodyText)throw new HttpError(400,"Paste the approved Ready for Pickup template body for a message preview.");
      const indices=[...bodyText.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map(m=>Number(m[1]));
      const unique=new Set(indices);
      if(unique.size!==entry.variables.length||entry.variables.some((_:any,i:number)=>!unique.has(i+1)))throw new HttpError(400,"Map every numbered variable in the approved body.");
      if(entry.variables.some((field:any)=>!["customerName","invoiceNo","invoiceDate","totalAmount","amountPaid","balanceAmount","rackNo","deliveryDate","customText"].includes(field)))throw new HttpError(400,"Ready for Pickup variables must be saved bill fields or a manual value.");
    }
    const key = name+"|"+language;
    if (seen.has(key)) throw new HttpError(400, "Duplicate template name and language.");
    seen.add(key);
    return {name,language,purpose,header,headerField,variables:[...entry.variables],bodyText};
  });
}


function canSendReadyPickup(bill:any){
  if(!bill||bill.type!=="order"||bill.orderCategory==="shop"||!["Packing Completed","Ready in Rack"].includes(bill.status))return false;
  const service=String(bill.courierservice||"").trim();
  return service===""||service==="Shop Pickup / Rack Collection";
}
function readyPickupPhone(bill:any){
  const phone=String(bill.mobile||"").replace(/\D/g,"").replace(/^(?:0091|91|0)(?=\d{10}$)/,"");
  if(!/^[6-9]\d{9}$/.test(phone))throw new HttpError(400,"Check the saved customer mobile number.");
  return "91"+phone;
}
function readyPickupDate(value:any){
  const date=String(value||"").trim();
  const parts=/^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  return parts?parts[3]+"/"+parts[2]+"/"+parts[1]:date;
}
function readyPickupValues(bill:any,template:any,manual:any){
  const paid=(Array.isArray(bill.payments)?bill.payments:[]).reduce((sum:number,p:any)=>sum+(Number(p.amount)||0),0);
  const total=Number(bill.total)||0;
  const values:any={customerName:bill.customer||"Customer",invoiceNo:bill.no||"",invoiceDate:readyPickupDate(bill.date),totalAmount:total.toFixed(2),amountPaid:paid.toFixed(2),balanceAmount:Math.max(0,total-paid).toFixed(2),rackNo:bill.rackNo||"",deliveryDate:readyPickupDate(bill.delivery||bill.deliverydate)};
  const mapped=template.variables.map((field:string,index:number)=>{
    const raw=field==="customText"?manual?.[String(index+1)]:values[field];
    return String(raw??"").replace(/\s+/g," ").trim().slice(0,250);
  });
  const missing=mapped.map((value:string,index:number)=>value?0:index+1).filter(Boolean);
  const preview=template.bodyText.replace(/\{\{\s*(\d+)\s*\}\}/g,(_:string,n:string)=>mapped[Number(n)-1]||"[Enter value]");
  return {mapped,missing,preview};
}
async function readyPickupCatalog(){
 const {rows}=await q("SELECT value FROM settings WHERE key = 'whatsapp_template_catalog_v1'");
 const catalog=rows[0]?.value??{revision:0,templates:DEFAULT_WA_TEMPLATES};
 const templates=validateWaTemplates(catalog.templates).filter((t:any)=>t.purpose==="ready_pickup"&&t.header==="none");
 return {revision:Number(catalog.revision)||0,templates};
}
async function resolveReadyPickup(input:any){
 if(!UUID_RE.test(String(input?.id||"")))throw new HttpError(400,"Invalid invoice ID.");
 const {rows}=await q("SELECT body,version FROM bills WHERE id=$1",[input.id]);
 const bill=rows[0]?.body;
 if(!bill||String(rows[0].version)!==String(input.version))throw new HttpError(409,"Bill changed. Reopen the saved bill before sending.");
 if(!canSendReadyPickup(bill))throw new HttpError(400,"Only packed or rack-ready shop pickup orders can receive this message.");
 const catalog=await readyPickupCatalog();
 if(catalog.revision!==input.catalogRevision)throw new HttpError(409,"Templates changed. Reopen the message preview.");
 const template=catalog.templates.find((t:any)=>t.name===input.name&&t.language===input.language);
 if(!template)throw new HttpError(400,"Choose a configured Ready for Pickup template.");
 const to=readyPickupPhone(bill);
 const {mapped,missing,preview}=readyPickupValues(bill,template,input.manual);
 return {bill,template,to,mapped,missing,preview};
}

// Invoice templates verified in WABBS: document header; six body variables; no dynamic URL button.
function invoiceTemplatePayload(b:any,language:string,documentUrl:string,phone:string){
  const total=Number(b.total);
  const amounts=Array.isArray(b.payments)?b.payments.map((p:any)=>Number(p.amount)):[];
  if(!Number.isFinite(total)||amounts.some((n:number)=>!Number.isFinite(n))||!b.no||!b.date)
    throw new HttpError(400,"Invoice number, date, total or payment amount is invalid.");
  const paid=amounts.reduce((sum:number,n:number)=>sum+n,0);
  const values=[b.customer||"Customer",b.no,readyPickupDate(b.date),total.toFixed(2),paid.toFixed(2),Math.max(0,total-paid).toFixed(2)];
  const variables=Object.fromEntries(values.map((x,i)=>["variables_"+(i+1),String(x).replace(/\s+/g," ").trim()]));
  if(Object.values(variables).some(v=>!v))throw new HttpError(400,"Complete all six invoice fields.");
  const filename="Invoice-"+String(b.no).replace(/[^a-zA-Z0-9_-]/g,"-").slice(0,80)+".pdf";
  return {to:"91"+phone,type:"template",template:{name:language==="ta"?"invoice_update_tamil":"invoice_update",language,header_type:"document",header_url:documentUrl,header_filename:filename,...variables}};
}
function invoiceAcceptance(status:number,result:any){
  if(status>=200&&status<300&&result?.success===true&&typeof result.message_id==="string"&&result.message_id.trim())
    return {accepted:true,messageId:result.message_id};
  const codeText=[result?.error?.code,result?.code,result?.error?.message,typeof result?.error==="string"?result.error:"",result?.message].filter(v=>typeof v==="string"||typeof v==="number").join(" ");
  const code=/\b(132001|132012|132000|131026|131047|131049|131042|130472)\b/.exec(codeText)?.[1];
  if(code==="132001")throw new HttpError(502,"Meta 132001: approved template name or language mismatch. Check WABBS Request Logs.");
  if(code==="132012"||code==="132000")throw new HttpError(502,"Meta "+code+": template parameter format or count mismatch. Check WABBS Request Logs.");
  if(code)throw new HttpError(502,"Meta rejected the message ("+code+"). Check WABBS Request Logs.");
  if(status===401)throw new HttpError(502,"WABBS rejected the API token (HTTP 401). Check token settings.");
  if(status===400||status===403||status===429||status===503)throw new HttpError(502,"WABBS rejected the request (HTTP "+status+"). Check Request Logs.");
  throw new HttpError(502,"WABBS acceptance unconfirmed (HTTP "+status+"). Check Report and Request Logs before retrying.");
}

// Exact Tamil utility templates submitted to Meta on 27 December 2026.
// No staff-selected template name or arbitrary message text reaches WABBS.
const ORDER_STATUS_TEMPLATES:any={
  "pickup": {
    "name": "order_ready_pickup",
    "label": "Shop Pickup / நேரில் பெறவும்",
    "body": "*Your Order Status*\n\nவணக்கம் {{1}},\n\nஉங்களது ஆர்டர் வெற்றிகரமாக தயாரித்து முடிக்கப்பட்டுவிட்டது.\nபில் எண்: {{2}}\n\nதயவுசெய்து கடைக்கு நேரில் வந்து உங்கள் ஆர்டரைப் பெற்றுக்கொள்ளவும்.\n\nநன்றி,\nRainbow Sports & JUSTHUE, பொம்மிடி"
  },
  "transport": {
    "name": "order_ready_transport",
    "label": "Transport / டிரான்ஸ்போர்ட்",
    "body": "*Your Order Status*\n\nவணக்கம் {{1}},\n\nஉங்களது ஆர்டர் வெற்றிகரமாக தயாரித்து முடிக்கப்பட்டுவிட்டது.\nபில் எண்: {{2}}\nமீதித் தொகை: ₹{{3}}\n\nமீதித் தொகை இருப்பின் செலுத்தவும். தொகை முழுமையாகப் பெறப்பட்டதும் உங்கள் ஆர்டர் டிரான்ஸ்போர்ட் மூலம் அனுப்பப்படும்.\n\nநன்றி,\nRainbow Sports & JUSTHUE, பொம்மிடி"
  },
  "courier": {
    "name": "order_ready_courier",
    "label": "Courier / கொரியர்",
    "body": "*Your Order Status*\n\nவணக்கம் {{1}},\n\nஉங்களது ஆர்டர் வெற்றிகரமாக தயாரித்து முடிக்கப்பட்டுவிட்டது.\nபில் எண்: {{2}}\nமீதித் தொகை: ₹{{3}}\n\nமீதித் தொகை இருப்பின் செலுத்தவும். தொகை முழுமையாகப் பெறப்பட்டதும் உங்கள் ஆர்டர் கொரியர் மூலம் அனுப்பப்படும்.\n\nநன்றி,\nRainbow Sports & JUSTHUE, பொம்மிடி"
  },
  "dispatched": {
    "name": "order_dispatched",
    "label": "Dispatched / அனுப்பப்பட்டது",
    "body": "*Your Order Status*\n\nவணக்கம் {{1}},\n\nஉங்களது ஆர்டர் அனுப்பப்பட்டுவிட்டது.\nபில் எண்: {{2}}\nஅனுப்பிய சேவை: {{3}}\nபார்சல் / LR / Tracking எண்: {{4}}\n\nஉங்கள் ஆர்டரைப் பெறுவதற்கு இந்த விவரங்களைப் பயன்படுத்திக் கொள்ளலாம்.\n\nநன்றி,\nRainbow Sports & JUSTHUE, பொம்மிடி"
  }
};
function statusDeliveryKind(bill:any){
 const service=String(bill?.courierservice||"").trim();
 if(service==="Shop Pickup / Rack Collection")return "pickup";
 if(["ST Courier","DTDC","Professional Courier"].includes(service))return "courier";
 if(service==="MSS Transport")return "transport";
 if(service==="other"){
   const other=String(bill.othercourierservice||"").trim();
   if(!other||/shop\s*(pickup|visit)|rack\s*collection/i.test(other))return "";
   if(/courier|கொரியர்/i.test(other))return "courier";
   // The form explicitly labels this option Other Transport.
   return "transport";
 }
 return "";
}
function statusKind(bill:any){
 if(!bill||bill.type!=="order"||bill.orderCategory==="shop")throw new HttpError(400,"Order Status is only for customer orders.");
 const kind=statusDeliveryKind(bill);
 if(!kind)throw new HttpError(400,"Select the delivery method in this bill first: Shop Pickup, Transport or Courier.");
 if(bill.status==="Courier / Bus"&&kind!=="pickup")return "dispatched";
 if(["Packing Completed","Ready in Rack"].includes(bill.status))return kind;
 throw new HttpError(400,"Order Status is available only after packing or actual dispatch.");
}
function statusText(value:any,max=250){
 return String(value??"").replace(/\s+/g," ").trim().slice(0,max);
}
function orderStatusPreview(bill:any,input:any){
 const kind=statusKind(bill),template=ORDER_STATUS_TEMPLATES[kind];
 const values=[statusText(bill.customer||"Customer"),statusText(bill.no)];
 if(kind==="transport"||kind==="courier"){
  const total=Number(bill.total),amounts=Array.isArray(bill.payments)?bill.payments.map((p:any)=>Number(p.amount)):[];
  if(bill.total===null||bill.total===""||!Number.isFinite(total)||amounts.some((v:number)=>!Number.isFinite(v)))
   throw new HttpError(400,"Check saved bill amounts.");
  const paid=amounts.reduce((sum:number,n:number)=>sum+n,0);
  values.push(Math.max(0,total-paid).toFixed(2));
 }
 if(kind==="dispatched"){
  const service=statusText(bill.courierservice==="other"?bill.othercourierservice:bill.courierservice);
  const tracking=input?.noTracking===true?"வழங்கப்படவில்லை":statusText(input?.tracking,120);
  values.push(service,tracking);
 }
 const missing=values.map((v,i)=>v?0:i+1).filter(Boolean);
 const preview=template.body.replace(/\{\{(\d+)\}\}/g,(_:string,n:string)=>values[Number(n)-1]||"[Enter value]");
 return {kind,template,mapped:values,missing,preview,customer:values[0],billNo:values[1],to:readyPickupPhone(bill)};
}
async function resolveOrderStatus(input:any){
 if(!UUID_RE.test(String(input?.id||"")))throw new HttpError(400,"Invalid invoice ID.");
 const {rows}=await q("SELECT body,version FROM bills WHERE id=$1",[input.id]);
 const bill=rows[0]?.body;
 if(!bill||String(rows[0].version)!==String(input.version))throw new HttpError(409,"Bill changed. Reopen the saved bill.");
 return orderStatusPreview(bill,input);
}
function orderStatusSendEnabled(name:string){
 const approved=String(process.env.WA_ORDER_STATUS_APPROVED||"").split(",").map(x=>x.trim());
 return process.env.WA_ORDER_STATUS_SEND_ENABLED==="true"&&approved.includes(name);
}
async function route(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const method = req.method;

  if (method !== "GET" && method !== "HEAD") {
    // CSRF protection: the app always sends this header; browsers block it cross-site without CORS.
    if (req.headers.get("x-rainbow-client") !== "1") throw new HttpError(400, "Request blocked.");
    const origin = req.headers.get("origin");
    if (origin && new URL(origin).host !== url.host) throw new HttpError(400, "Request blocked.");
  }

  // --- auth ---
  if (path === "/api/auth/status" && method === "GET") {
    const staff = await currentStaff(req);
    const { rows } = await q(`SELECT EXISTS (SELECT 1 FROM staff WHERE role = 'admin') AS has_admin`);
    return json({ user: staff, needsSetup: !rows[0].has_admin });
  }

  if (path === "/api/auth/setup" && method === "POST") {
    const body = await readJson(req);
    const setupKey = process.env.RAINBOW_SETUP_KEY || "";
    const given = String(body.setupKey || "");
    if (setupKey.length < 8) throw new HttpError(400, "First-time setup is not enabled yet. Add the RAINBOW_SETUP_KEY environment variable in Netlify and redeploy.");
    const keyOk = setupKey.length >= 8 && given.length === setupKey.length && timingSafeEqual(Buffer.from(given), Buffer.from(setupKey));
    if (!keyOk) throw new HttpError(401, "The setup key is not correct.");
    const name = checkName(body.name);
    const mobile = normaliseMobile(body.mobile);
    const hash = await hashPassword(checkPassword(body.password));
    const id = await transaction(async (c) => {
      const { rows } = await c.query(`SELECT 1 FROM staff WHERE role = 'admin'`);
      if (rows.length) throw new HttpError(409, "An admin account already exists. Please sign in.");
      const { rows: created } = await c.query(
        `INSERT INTO staff (name, mobile, password_hash, role) VALUES ($1, $2, $3, 'admin')
         ON CONFLICT (mobile) DO UPDATE SET role = 'admin', password_hash = EXCLUDED.password_hash, name = EXCLUDED.name, active = TRUE
         RETURNING id`,
        [name, mobile, hash],
      );
      return created[0].id;
    });
    return json({ ok: true }, 200, { "Set-Cookie": await createSession(id) });
  }

  if (path === "/api/auth/login" && method === "POST") {
    const body = await readJson(req);
    let mobile = "";
    try {
      mobile = normaliseMobile(body.mobile);
    } catch {
      throw new HttpError(401, "Mobile number or password is incorrect.");
    }
    const password = String(body.password || "").slice(0, 128);
    const { rows } = await q(`SELECT id, password_hash, active, failed_logins, locked_until FROM staff WHERE mobile = $1`, [mobile]);
    const staff = rows[0];
    if (staff?.locked_until && new Date(staff.locked_until) > new Date())
      throw new HttpError(429, "Too many wrong attempts. Try again after 15 minutes.");
    const ok = staff ? await verifyPassword(password, staff.password_hash) : (await verifyPassword(password, await DUMMY_HASH), false);
    if (!ok || !staff.active) {
      if (staff)
        await q(
          `UPDATE staff SET
             locked_until = CASE WHEN failed_logins + 1 >= 5 THEN NOW() + INTERVAL '15 minutes' ELSE locked_until END,
             failed_logins = CASE WHEN failed_logins + 1 >= 5 THEN 0 ELSE failed_logins + 1 END
           WHERE id = $1`,
          [staff.id],
        );
      throw new HttpError(401, staff && ok && !staff.active ? "This staff account is disabled." : "Mobile number or password is incorrect.");
    }
    await q(`UPDATE staff SET failed_logins = 0, locked_until = NULL WHERE id = $1`, [staff.id]);
    return json({ ok: true }, 200, { "Set-Cookie": await createSession(staff.id) });
  }

  if (path === "/api/auth/logout" && method === "POST") {
    const token = cookieValue(req, SESSION_COOKIE);
    if (token) await q(`DELETE FROM sessions WHERE token_hash = $1`, [sha256(token)]);
    return json({ ok: true }, 200, { "Set-Cookie": sessionCookie("", 0) });
  }

  if (path === "/api/auth/password" && method === "POST") {
    const staff = await requireStaff(req);
    const body = await readJson(req);
    const { rows } = await q(`SELECT password_hash FROM staff WHERE id = $1`, [staff.id]);
    if (!(await verifyPassword(String(body.current || "").slice(0, 128), rows[0].password_hash)))
      throw new HttpError(400, "Current password is incorrect.");
    await q(`UPDATE staff SET password_hash = $2 WHERE id = $1`, [staff.id, await hashPassword(checkPassword(body.next))]);
    const token = cookieValue(req, SESSION_COOKIE) || "";
    await q(`DELETE FROM sessions WHERE staff_id = $1 AND token_hash <> $2`, [staff.id, sha256(token)]);
    return json({ ok: true });
  }

  // --- staff management (admin) ---
  if (path === "/api/staff" && method === "GET") {
    await requireAdmin(req);
    const { rows } = await q(`SELECT id, name, mobile, role, active, created_at FROM staff ORDER BY id`);
    return json({ staff: rows });
  }
  if (path === "/api/staff" && method === "POST") {
    await requireAdmin(req);
    const body = await readJson(req);
    const role = body.role === "admin" ? "admin" : "staff";
    const { rows } = await q(
      `INSERT INTO staff (name, mobile, password_hash, role) VALUES ($1, $2, $3, $4) ON CONFLICT (mobile) DO NOTHING RETURNING id`,
      [checkName(body.name), normaliseMobile(body.mobile), await hashPassword(checkPassword(body.password)), role],
    );
    if (!rows.length) throw new HttpError(409, "A staff account with this mobile number already exists.");
    return json({ ok: true, id: rows[0].id });
  }
  const staffMatch = /^\/api\/staff\/(\d+)$/.exec(path);
  if (staffMatch && method === "PATCH") {
    const admin = await requireAdmin(req);
    const id = Number(staffMatch[1]);
    const body = await readJson(req);
    if (id === admin.id && (body.active === false || body.role === "staff"))
      throw new HttpError(400, "You cannot disable or demote your own admin account.");
    if (body.password !== undefined) {
      await q(`UPDATE staff SET password_hash = $2, failed_logins = 0, locked_until = NULL WHERE id = $1`, [id, await hashPassword(checkPassword(body.password))]);
      await q(`DELETE FROM sessions WHERE staff_id = $1`, [id]);
    }
    if (typeof body.active === "boolean") {
      await q(`UPDATE staff SET active = $2 WHERE id = $1`, [id, body.active]);
      if (!body.active) await q(`DELETE FROM sessions WHERE staff_id = $1`, [id]);
    }
    if (body.role === "admin" || body.role === "staff") await q(`UPDATE staff SET role = $2 WHERE id = $1`, [id, body.role]);
    if (body.name !== undefined) await q(`UPDATE staff SET name = $2 WHERE id = $1`, [id, checkName(body.name)]);
    return json({ ok: true });
  }


  const pdfMatch=path.match(/^\/api\/invoice-pdf\/([a-f0-9]{64})\.pdf$/);
  if(method==="GET" && pdfMatch){
    const {rows}=await q("SELECT pdf FROM wa_invoice_links WHERE hash=$1 AND expires>now()",[sha256(pdfMatch[1])]);
    if(!rows.length)throw new HttpError(404,"Invoice link expired or unavailable.");
    return new Response(new Uint8Array(rows[0].pdf),{headers:{"Content-Type":"application/pdf","Content-Disposition":"inline; filename=invoice.pdf","Cache-Control":"private, no-store","Referrer-Policy":"no-referrer","X-Robots-Tag":"noindex","X-Content-Type-Options":"nosniff"}});
  }

  if(path==="/api/whatsapp/order-status-preview"&&method==="POST"){
    await requireStaff(req);
    const ready=await resolveOrderStatus(await readJson(req));
    return json({kind:ready.kind,label:ready.template.label,templateName:ready.template.name,customer:ready.customer,billNo:ready.billNo,to:ready.to,missing:ready.missing,preview:ready.preview,sendEnabled:orderStatusSendEnabled(ready.template.name)});
  }
  if(path==="/api/whatsapp/order-status-send"&&method==="POST"){
    await requireStaff(req);
    const input=await readJson(req);
    if(input?.customerConsent!==true)throw new HttpError(400,"Customer consent is required.");
    // Re-read the saved bill, so staff cannot choose an inappropriate template or an incorrect balance.
    const ready=await resolveOrderStatus(input);
    if(!orderStatusSendEnabled(ready.template.name))throw new HttpError(503,"Order Status sending is disabled until this exact Meta template is approved and tested.");
    if(ready.missing.length)throw new HttpError(400,"Complete the missing tracking number or choose No tracking number.");
    if(input.templateName!==ready.template.name||input.preview!==ready.preview)throw new HttpError(409,"Bill or message changed. Preview again.");
    const token=process.env.WABBS_API_TOKEN;
    if(!token)throw new HttpError(503,"Set WABBS_API_TOKEN on Netlify.");
    const variables=Object.fromEntries(ready.mapped.map((value:string,i:number)=>["variables_"+(i+1),value]));
    const payload={to:ready.to,type:"template",template:{name:ready.template.name,language:"ta",...variables}};
    let response:Response;
    try{
      response=await fetch("https://wabbs.in/api/wa-send",{method:"POST",redirect:"error",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:JSON.stringify(payload),signal:AbortSignal.timeout(12000)});
    }catch{
      throw new HttpError(502,"WABBS acceptance unconfirmed. Check Report before retrying.");
    }
    return json(invoiceAcceptance(response.status,await response.json().catch(()=>null)));
  }

  if(path==="/api/whatsapp/ready-templates"&&method==="GET"){
    await requireStaff(req);
    const catalog=await readyPickupCatalog();
    return json({...catalog,sendEnabled:process.env.WA_READY_SEND_ENABLED==="true"});
  }
  if(path==="/api/whatsapp/ready-preview"&&method==="POST"){
    await requireStaff(req);
    const input=await readJson(req);
    const ready=await resolveReadyPickup(input);
    return json({customer:ready.bill.customer||"Customer",billNo:ready.bill.no,to:ready.to,mapped:ready.mapped,missing:ready.missing,preview:ready.preview,sendEnabled:process.env.WA_READY_SEND_ENABLED==="true"});
  }
  if(path==="/api/whatsapp/ready-send"&&method==="POST"){
    await requireStaff(req);
    const input=await readJson(req);
    if(input?.customerConsent!==true)throw new HttpError(400,"Customer consent is required.");
    if(process.env.WA_READY_SEND_ENABLED!=="true")throw new HttpError(503,"Ready for Pickup sending is disabled until the approved template is verified.");
    const token=process.env.WABBS_API_TOKEN;
    if(!token)throw new HttpError(503,"Set WABBS_API_TOKEN on Netlify.");
    const ready=await resolveReadyPickup(input);
    if(ready.missing.length)throw new HttpError(400,"Complete all mapped values before sending.");
    const variables=Object.fromEntries(ready.mapped.map((value:string,i:number)=>["variables_"+(i+1),value]));
    const payload={to:ready.to,type:"template",template:{name:ready.template.name,language:ready.template.language,...variables}};
    const response=await fetch("https://wabbs.in/api/wa-send",{method:"POST",redirect:"error",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:JSON.stringify(payload),signal:AbortSignal.timeout(12000)});
    const result:any=await response.json();
    if(!response.ok||result.success!==true||!result.message_id)throw new HttpError(502,"WABBS did not confirm acceptance. Check WhatsApp before retrying.");
    return json({accepted:true,messageId:result.message_id});
  }

  if(path==="/api/whatsapp/send" && method==="POST"){
    await requireStaff(req);
    const {id,version,language,jpeg,sample,mobile}=await readJson(req);
    if(sample===true){await requireAdmin(req);}
    const {WABBS_API_TOKEN:token,WA_PUBLIC_ORIGIN:origin}=process.env;
    if(!token)throw new HttpError(503,"Set WABBS_API_TOKEN on Netlify.");
    if(!["ta","en"].includes(language))throw new HttpError(400,"Unknown language");
    const {rows}=sample===true?{rows:[{body:{mobile,customer:"Test Customer",total:100,no:"TEST-"+randomBytes(4).toString("hex").toUpperCase(),date:new Date().toLocaleDateString("en-GB",{timeZone:"Asia/Kolkata"}),payments:[],type:"sample"},version}]}:await q("SELECT body,version FROM bills WHERE id=$1",[id]);
    const b=rows[0]?.body;
    if(!b||b.type==="quotation"||String(rows[0].version)!==String(version))throw new HttpError(409,"Reopen the saved invoice.");
    const phone=String(b.mobile||"").replace(/\D/g,"").replace(/^(?:0091|91|0)(?=\d{10}$)/,"");
    if(!/^[6-9]\d{9}$/.test(phone))throw new HttpError(400,"Check customer mobile number.");
    // Generate a real PDF for both approved document-header templates.
    let documentUrl="";
    {
      if(!origin||!/^https:\/\/[a-z0-9.-]+$/i.test(origin)||new URL(origin).origin!==url.origin)throw new HttpError(503,"Set WA_PUBLIC_ORIGIN to this HTTPS site without trailing slash.");
      const doc=await PDFDocument.create();
      if(sample===true){
        const page=doc.addPage([540,450]);
        const line=(text:string,y:number,size=14,x=35)=>page.drawText(text,{x,y,size});
        line("RAINBOW SPORTS   /   BOMMIDI",397,18);
        line("TEST INVOICE",330,30);
        line(b.no+"   |   "+b.date,295);
        line("Sample T-shirt     x 1",226);line("INR 100.00",226,14,395);
        page.drawLine({start:{x:35,y:209},end:{x:505,y:209},thickness:1});
        line("Sample total",180,16);line("INR 100.00",180,16,395);
        line("NO PAYMENT REQUIRED",98,20);
        line("WhatsApp delivery test only. No sale or tax invoice was issued.",63,12);
      }else{
      if(typeof jpeg!=="string"||!jpeg.startsWith("/9j/")||jpeg.length>4200000)throw new HttpError(400,"Invalid or oversized invoice image.");
      const image=await doc.embedJpg(Buffer.from(jpeg,"base64"));
      const height=560*image.height/image.width;
      if(height>5000)throw new HttpError(400,"Invoice too long.");
      const page=doc.addPage([596,Math.max(842,height+36)]);
      page.drawImage(image,{x:18,y:page.getHeight()-height-18,width:560,height});
      }
      const key=randomBytes(32).toString("hex");
      documentUrl=origin+"/api/invoice-pdf/"+key+".pdf";
      // Validate the saved values before writing the temporary PDF link.
      invoiceTemplatePayload(b,language,documentUrl,phone);
      await q("DELETE FROM wa_invoice_links WHERE expires<=now()");
      await q("INSERT INTO wa_invoice_links VALUES($1,$2,now()+interval '7 days')",[sha256(key),Buffer.from(await doc.save())]);

    }
    const payload=invoiceTemplatePayload(b,language,documentUrl,phone);
    let response:Response;
    try{
      response=await fetch("https://wabbs.in/api/wa-send",{method:"POST",redirect:"error",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:JSON.stringify(payload),signal:AbortSignal.timeout(12000)});
    }catch{
      throw new HttpError(502,"WABBS acceptance unconfirmed. Check Report and Request Logs before retrying.");
    }
    const result:any=await response.json().catch(()=>null);
    return json(invoiceAcceptance(response.status,result));
  }

  // --- bills ---
  if (path === "/api/bills" && method === "GET") {
    await requireStaff(req);
    const since = Math.max(0, Number(url.searchParams.get("since")) || 0);
    const [{ rows }, { rows: settingsRows }] = await Promise.all([
      q(`SELECT body, version, sequence, change_seq FROM bills WHERE change_seq > $1 ORDER BY sequence`, [since]),
      q(`SELECT value FROM settings WHERE key = 'billing_staff_names'`),
    ]);
    const seq = rows.reduce((max, row) => Math.max(max, Number(row.change_seq)), since);
    return json({ bills: rows.map(billRow), seq, billingStaff: settingsRows[0]?.value ?? {} });
  }
  if (path === "/api/bills" && method === "POST") {
    const staff = await requireStaff(req);
    const body = await readJson(req);
    return json({ bills: await saveBills(staff, body.changes) });
  }
  if (path === "/api/import" && method === "POST") {
    const staff = await requireStaff(req);
    return json(await importBills(staff, await readJson(req)));
  }

  // --- attachments ---
  if (path === "/api/attachments" && method === "GET") {
    await requireStaff(req);
    const billId = String(url.searchParams.get("bill") || "").toLowerCase();
    if (!UUID_RE.test(billId)) throw new HttpError(400, "Invalid bill.");
    const { rows } = await q(
      `SELECT id, bill_id AS "billId", name, kind, mime, size, created_at AS created FROM attachments WHERE bill_id = $1 ORDER BY created_at, id`,
      [billId],
    );
    return json({ attachments: rows });
  }
  if (path === "/api/attachments" && method === "POST") {
    return uploadAttachment(await requireStaff(req), req, url);
  }
  const fileMatch = /^\/api\/attachments\/([0-9a-f-]{36})$/i.exec(path);
  if (fileMatch && method === "GET") {
    await requireStaff(req);
    const { rows } = await q(`SELECT mime FROM attachments WHERE id = $1`, [fileMatch[1].toLowerCase()]);
    if (!rows.length) throw new HttpError(404, "Attachment not found.");
    const data = await files().get(fileMatch[1].toLowerCase(), { type: "arrayBuffer" });
    if (!data) throw new HttpError(404, "Attachment file is missing.");
    return new Response(data, {
      headers: {
        "Content-Type": rows[0].mime,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "Content-Disposition": "attachment",
      },
    });
  }
  if (fileMatch && method === "DELETE") {
    await requireStaff(req);
    const id = fileMatch[1].toLowerCase();
    await q(`DELETE FROM attachments WHERE id = $1`, [id]);
    await files().delete(id);
    return json({ ok: true });
  }

  if (path === "/api/settings/billing-staff" && method === "POST") {
    await requireStaff(req);
    const body = await readJson(req);
    const name = checkName(body?.name);
    const key = name.toLowerCase();
    const { rows } = await q(
      `INSERT INTO settings (key, value, updated_at)
       VALUES ('billing_staff_names', jsonb_build_object($1::text, $2::text), NOW())
       ON CONFLICT (key) DO UPDATE SET value = settings.value || EXCLUDED.value, updated_at = NOW()
       RETURNING value`,
      [key, body.remove === true ? null : name],
    );
    return json({ billingStaff: rows[0].value });
  }

  // --- shared shop settings ---
  // Non-secret WhatsApp provider configuration only. Credentials stay in
  // server environment variables once a provider-specific adapter is added.

  // Admin-only catalog. This stores mappings; it intentionally does not send messages.
  if (path === "/api/settings/whatsapp-templates" && method === "GET") {
    await requireAdmin(req);
    const { rows } = await q("SELECT value FROM settings WHERE key = 'whatsapp_template_catalog_v1'");
    return json(rows[0]?.value ?? {revision:0,templates:DEFAULT_WA_TEMPLATES});
  }
  if (path === "/api/settings/whatsapp-templates" && method === "PUT") {
    await requireAdmin(req);
    const input = await readJson(req);
    if (!Number.isSafeInteger(input?.revision) || input.revision < 0) throw new HttpError(400, "Invalid catalog revision.");
    const templates = validateWaTemplates(input.templates);
    const saved = await transaction(async (c) => {
      const {rows} = await c.query("SELECT value FROM settings WHERE key = 'whatsapp_template_catalog_v1' FOR UPDATE");
      const revision = Number(rows[0]?.value?.revision ?? 0);
      if (revision !== input.revision) throw new HttpError(409, "Templates changed on another device. Reload and try again.");
      const value = {revision:revision+1,templates};
      await c.query("INSERT INTO settings (key,value,updated_at) VALUES ('whatsapp_template_catalog_v1',$1::jsonb,NOW()) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()", [JSON.stringify(value)]);
      return value;
    });
    return json(saved);
  }

  if (path === "/api/settings/whatsapp" && method === "GET") {
    await requireAdmin(req);
    const { rows } = await q(`SELECT value FROM settings WHERE key = 'whatsapp_invoice'`);
    return json({ config: rows[0]?.value ?? null, connected: false });
  }
  if (path === "/api/settings/whatsapp" && method === "PUT") {
    await requireAdmin(req);
    const body = await readJson(req);
    const input = body?.config ?? {};
    const config: Record<string, string> = {};
    for (const field of ["provider", "endpoint", "senderId", "templateName", "templateId", "language"]) {
      config[field] = String(input[field] ?? "").trim().slice(0, 400);
    }
    if (config.endpoint) {
      let endpoint: URL;
      try { endpoint = new URL(config.endpoint); }
      catch { throw new HttpError(400, "Enter a valid HTTPS provider endpoint."); }
      if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
        throw new HttpError(400, "Use a clean HTTPS endpoint without credentials or query parameters.");
    }
    if (config.templateName && !/^[a-z0-9_]{1,100}$/.test(config.templateName))
      throw new HttpError(400, "Template name must contain lowercase letters, numbers or underscores.");
    if (!/^[a-z]{2,3}(?:_[A-Z]{2})?$/.test(config.language))
      throw new HttpError(400, "Enter a valid template language code, e.g. en or en_US.");
    await q(
      `INSERT INTO settings (key, value, updated_at) VALUES ('whatsapp_invoice', $1::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [JSON.stringify(config)],
    );
    return json({ ok: true, config, connected: false });
  }

  if (path === "/api/settings/shop" && method === "GET") {
    await requireStaff(req);
    const { rows } = await q(`SELECT value FROM settings WHERE key = 'shop'`);
    return json({ shop: rows[0]?.value || null });
  }
  if (path === "/api/settings/shop" && method === "PUT") {
    await requireStaff(req);
    const body = await readJson(req);
    const shop: Record<string, string> = {};
    for (const key of ["shopname", "shopphone", "shopaddress", "shoppin", "shopgst"]) shop[key] = String(body?.shop?.[key] ?? "").slice(0, 400);
    await q(
      `INSERT INTO settings (key, value, updated_at) VALUES ('shop', $1::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [JSON.stringify(shop)],
    );
    return json({ ok: true, shop });
  }

  throw new HttpError(404, "Not found.");
}

export default async (req: Request) => {
  try {
    return await route(req);
  } catch (error) {
    if (error instanceof HttpError) return json({ error: error.message }, error.status);
    console.error("API error", error);
    return json({ error: "Server error. Please try again." }, 500);
  }
};

export const config: Config = {
  path: "/api/*",
};
