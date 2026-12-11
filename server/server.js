import express from "express";
import multer from "multer";
import pdf from "pdf-parse/lib/pdf-parse.js";
import mammoth from "mammoth";
import JSZip from "jszip";
import Anthropic from "@anthropic-ai/sdk";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = path.join(root, "data", "docs.json");
const MODEL = process.env.CLAUDE_MODEL || "claude-sonnet-5-5";
const hasKey = !!process.env.ANTHROPIC_API_KEY;
const client = hasKey ? new Anthropic() : null;

const docs = fs.existsSync(DATA) ? JSON.parse(fs.readFileSync(DATA, "utf8")) : [];
const persist = () => fs.writeFileSync(DATA, JSON.stringify(docs));

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(root, "app")));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

const pub = (d) => ({ id: d.id, course: d.course, name: d.name, type: d.type, pages: d.pages, real: true });
const find = (id) => docs.find((d) => d.id === id);

/* ---- Claude yardımcıları ---- */
const MAX_CHARS = 150_000;
function context(ds, onlyPage) {
  let out = "";
  for (const d of ds)
    d.pages.forEach((pg, i) => {
      if (onlyPage && onlyPage !== i + 1) return;
      out += `\n<page doc="${d.name}" n="${i + 1}">\n${pg.p.join("\n")}\n</page>`;
    });
  return out.slice(0, MAX_CHARS);
}
async function claude(system, user, max = 2000) {
  if (!client) throw Object.assign(new Error("ANTHROPIC_API_KEY tanımlı değil (.env dosyasına ekle)."), { status: 503 });
  const r = await client.messages.create({
    model: MODEL,
    max_tokens: max,
    system,
    messages: [{ role: "user", content: user }],
  });
  return r.content.filter((b) => b.type === "text").map((b) => b.text).join("");
}
function parseJSON(t) {
  const m = t.match(/[\[{][\s\S]*[\]}]/);
  if (!m) throw new Error("Model geçerli JSON döndürmedi.");
  return JSON.parse(m[0]);
}
const BASE = `Sen StudyNav, öğrencilerin ders materyalleriyle çalışmasına yardım eden bir asistansın.
Yalnızca <materyal> içindeki metne dayan. Materyalde olmayan bilgiyi uydurma; yoksa bunu açıkça söyle.
Türkçe yaz. Kaynak sayfalar <page n="..."> etiketlerinden gelir.`;

const STYLE = {
  short: "\nCevaplarını kısa tut: en fazla 2-3 cümle.",
  long: "\nCevaplarını ayrıntılı ver: kavramı açıkla, adım adım ilerle ve gerektiğinde örnek ekle.",
};
const base = (req) =>
  BASE +
  (STYLE[req.body?.style] || "") +
  (req.body?.lang === "en" ? "\nWrite your answer in English (keep quotes verbatim from the material)." : "");
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error(e.message);
  res.status(e.status && e.status < 600 ? e.status : 500).json({ error: e.message });
});

/* ---- API ---- */
app.get("/api/status", (_, res) => res.json({ ai: hasKey, model: MODEL, docs: docs.length }));
app.get("/api/docs", (_, res) => res.json(docs.map(pub)));

/* ---- Dosya türüne göre metin çıkarma: her biri [{t, p:[paragraflar]}] döndürür ---- */
const splitParas = (t) => t.split(/\n{2,}|\n(?=[A-ZÇĞİÖŞÜ0-9])/).map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);
const NOTEXT = "(Bu sayfada metin bulunamadı — taranmış görsel olabilir.)";

async function extractPdf(buf) {
  const pages = [];
  await pdf(buf, {
    pagerender: async (pd) => {
      const tc = await pd.getTextContent();
      let last, txt = "";
      for (const it of tc.items) {
        txt += (last && last !== it.transform[5] ? "\n" : "") + it.str;
        last = it.transform[5];
      }
      pages.push(txt);
      return txt;
    },
  });
  return pages.map((t, i) => ({ t: `Sayfa ${i + 1}`, p: splitParas(t) }));
}

const xmlText = (xml) =>
  xml.split(/<\/a:p>/).map((para) => [...para.matchAll(/<a:t[^>]*>([^<]*)<\/a:t>/g)].map((m) => m[1]).join(""))
    .map((s) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").trim())
    .filter(Boolean);

async function extractPptx(buf) {
  const zip = await JSZip.loadAsync(buf);
  const slides = Object.keys(zip.files)
    .map((n) => n.match(/^ppt\/slides\/slide(\d+)\.xml$/))
    .filter(Boolean)
    .sort((a, b) => a[1] - b[1]);
  const out = [];
  for (const m of slides) {
    const paras = xmlText(await zip.file(m[0]).async("string"));
    out.push({ t: `Slayt ${m[1]}`, p: paras });
  }
  return out;
}

async function extractDocx(buf) {
  const { value } = await mammoth.extractRawText({ buffer: buf });
  const paras = value.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  // Word'de sayfa kavramı yok: ~1800 karakterlik bölümlere ayır
  const out = [];
  let cur = [], len = 0;
  for (const p of paras) {
    cur.push(p); len += p.length;
    if (len > 1800) { out.push({ t: `Bölüm ${out.length + 1}`, p: cur }); cur = []; len = 0; }
  }
  if (cur.length) out.push({ t: `Bölüm ${out.length + 1}`, p: cur });
  return out;
}

const EXTRACT = { pdf: extractPdf, pptx: extractPptx, docx: extractDocx };

app.post("/api/upload", upload.array("files"), wrap(async (req, res) => {
  const added = [];
  for (const f of req.files || []) {
    const orig = Buffer.from(f.originalname, "latin1").toString("utf8");
    const ext = (orig.match(/\.(pdf|docx|pptx)$/i) || [])[1]?.toLowerCase();
    if (!ext) throw Object.assign(new Error(`Desteklenmeyen dosya türü: ${orig}. PDF, Word (.docx) veya PowerPoint (.pptx) yükle.`), { status: 400 });
    const pages = await EXTRACT[ext](f.buffer);
    pages.forEach((pg) => { if (!pg.p.length) pg.p = [NOTEXT]; });
    if (!pages.length) throw Object.assign(new Error(`${orig} içinde metin bulunamadı.`), { status: 422 });
    const d = {
      id: Date.now() + Math.floor(Math.random() * 1000),
      course: req.body.course || "bio",
      name: orig.replace(/\.(pdf|docx|pptx)$/i, ""),
      type: ext,
      pages,
    };
    docs.push(d);
    added.push(pub(d));
  }
  persist();
  res.json(added);
}));

app.patch("/api/docs/:id", wrap(async (req, res) => {
  const d = find(+req.params.id);
  if (!d) return res.status(404).json({ error: "Doküman bulunamadı" });
  const { name, course } = req.body || {};
  if (typeof name === "string" && name.trim()) d.name = name.trim().slice(0, 200);
  if (typeof course === "string" && course) d.course = course;
  persist();
  res.json(pub(d));
}));

app.delete("/api/docs/:id", (req, res) => {
  const i = docs.findIndex((d) => d.id === +req.params.id);
  if (i >= 0) docs.splice(i, 1), persist();
  res.json({ ok: true });
});

app.post("/api/ask", wrap(async (req, res) => {
  const { docId, question, scope, page } = req.body;
  const d = find(docId);
  if (!d) return res.status(404).json({ error: "Doküman bulunamadı" });
  const ds = scope === "course" ? docs.filter((x) => x.course === d.course) : [d];
  const text = await claude(
    base(req) + `\nSadece JSON döndür: {"answer":"...","citations":[{"page":N,"quote":"materyalden birebir kısa alıntı"}]}. Cevapta atıf için sayfa numarası ver, alıntı materyalde birebir geçmeli.`,
    `<materyal>${context(ds, scope === "page" ? page : 0)}\n</materyal>\n\nSoru: ${question}`,
  );
  res.json(parseJSON(text));
}));

app.post("/api/summary", wrap(async (req, res) => {
  const { docId, len } = req.body;
  const d = find(docId);
  if (!d) return res.status(404).json({ error: "Doküman bulunamadı" });
  const spec = { s: "2 cümlelik kısa özet", m: "4-6 maddelik özet", l: "kavram kavram detaylı özet (8-12 madde), her maddenin sonuna [sayfa] atfı koy, örn. [2]" }[len] || "özet";
  const text = await claude(
    base(req) + `\nİstenen: ${spec}. Sadece JSON döndür: {"items":["..."]} (kısa özet için tek elemanlı dizi). Kalın için <b>…</b> kullanabilirsin.`,
    `<materyal>${context([d])}\n</materyal>`,
  );
  res.json(parseJSON(text));
}));

app.post("/api/quiz", wrap(async (req, res) => {
  const { docId, n = 3, difficulty = "all" } = req.body;
  const d = find(docId);
  if (!d) return res.status(404).json({ error: "Doküman bulunamadı" });
  const diff = { e: "kolay", m: "orta", h: "zor" }[difficulty] || "karışık zorlukta";
  const text = await claude(
    base(req) + `\n${n} adet ${diff} çoktan seçmeli soru üret. Her soru 4 seçenekli, tek doğru cevaplı olsun ve materyale dayansın.
Sadece JSON dizi döndür: [{"q":"...","o":["A","B","C","D"],"a":doğruIndeks(0-3),"p":kaynakSayfaNo,"d":"e|m|h","e":"neden doğru, kısa"}]`,
    `<materyal>${context([d])}\n</materyal>`,
    3000,
  );
  res.json(parseJSON(text));
}));

app.post("/api/cards", wrap(async (req, res) => {
  const d = find(req.body.docId);
  if (!d) return res.status(404).json({ error: "Doküman bulunamadı" });
  const text = await claude(
    base(req) + `\n8 adet flashcard üret. Sadece JSON dizi döndür: [["ön yüz (kavram)","arka yüz (kısa tanım) (s.N)"]]`,
    `<materyal>${context([d])}\n</materyal>`,
  );
  res.json(parseJSON(text));
}));

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`StudyNav → http://localhost:${port}  (AI: ${hasKey ? "açık, " + MODEL : "KAPALI — ANTHROPIC_API_KEY yok"})`));
