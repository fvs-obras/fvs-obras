// Liga o sistema de FVs ao Firebase (login Google / Microsoft / e-mail e senha + Firestore).
// O app usa a mesma interface que usava no Claude: claude.use("db" | "user" | "assets" | "downloads").
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, OAuthProvider, signInWithPopup, signInWithRedirect, getRedirectResult, onAuthStateChanged, signOut,
  signInWithEmailAndPassword, createUserWithEmailAndPassword, sendPasswordResetEmail, sendEmailVerification, updateProfile
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  doc, collection, query, orderBy, limit, where, getDoc, getDocs, setDoc, updateDoc, deleteDoc, deleteField, onSnapshot, FieldPath, writeBatch, waitForPendingWrites
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const $ = s => document.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const gate = (html) => { $("#gate").classList.remove("hidden"); $("#gate-body").innerHTML = html; };
const hideGate = () => $("#gate").classList.add("hidden");

const cfg = window.FIREBASE_CONFIG || {};
if (!cfg.apiKey || String(cfg.apiKey).startsWith("COLE")) {
  gate(`<p><b>Falta configurar o Firebase.</b></p><p>Abra o arquivo <b>firebase-config.js</b> e cole a configuração do seu projeto, como explicado no LEIA-ME.</p>`);
  throw new Error("firebase-config.js não preenchido");
}
const ADMINS = (window.ADMIN_EMAILS || []).map(e => String(e).trim().toLowerCase());

const app = initializeApp(cfg);
const auth = getAuth(app);
auth.languageCode = "pt-BR";
let fs;
try { fs = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) }); }
catch { fs = initializeFirestore(app, {}); }

/* ---------- erros de escrita -> mesmo formato que o app já trata ---------- */
const mapErr = e => {
  const c = e && e.code;
  if (c === "permission-denied") return { code: "invalid_argument", message: e.message };
  if (c === "resource-exhausted") return { code: "quota_exceeded", message: e.message };
  if (c === "not-found") return { code: "not_found", message: e.message };
  return { code: "unavailable", message: (e && e.message) || "" };
};
const report = (e, path = "") => { const m = mapErr(e); if (m.code === "not_found") return; console.warn("Firestore:", e); window.__onWriteError && window.__onWriteError(m, path); };
/* alterações gravadas no aparelho que o servidor ainda não confirmou (sem internet ou sinal fraco) */
let pendingN = 0, carry = true;
const emitPending = () => window.dispatchEvent(new CustomEvent("fb-pending", { detail: { n: pendingN, carry } }));
const track = (p, path, quiet) => { pendingN++; emitPending(); p.catch(e => quiet ? console.warn("Firestore (sem aviso):", path, e && e.code) : report(e, path)).finally(() => { pendingN = Math.max(0, pendingN - 1); emitPending(); }); return Promise.resolve(); };

/* ---------- banco (Firestore) ---------- */
const isPlain = v => v && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
function flatten(obj, prefix = [], out = []) {
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (isPlain(v) && Object.keys(v).length) flatten(v, prefix.concat(k), out);
    else out.push([new FieldPath(...prefix, k), v === undefined ? null : v]);
  }
  return out;
}
const snapDoc = s => ({ id: s.id, exists: s.exists(), data: () => s.data(), metadata: s.metadata });
const snapQuery = qs => ({ docs: qs.docs.map(d => ({ id: d.id, exists: true, data: () => d.data(), metadata: d.metadata })), size: qs.size, empty: qs.empty, metadata: qs.metadata, docChanges: () => [] });

function wrapDoc(path) {
  const ref = doc(fs, path);
  return {
    id: ref.id, path,
    get: async () => snapDoc(await getDoc(ref)),
    // Escritas não esperam o servidor: funcionam offline e sincronizam quando o sinal voltar.
    // { quiet: true }: gravações de fundo (presença, números do painel) que nunca mostram aviso se forem recusadas
    set: (data, o) => track(setDoc(ref, data), path, o && o.quiet),
    update: (data, o) => {
      const pairs = flatten(data); if (!pairs.length) return Promise.resolve();
      return track(updateDoc(ref, ...pairs.flat()), path, o && o.quiet);
    },
    // cria o documento se ainda não existir e junta os campos (mapas aninhados são mesclados)
    merge: (data, o) => track(setDoc(ref, data, { merge: true }), path, o && o.quiet),
    delete: () => track(deleteDoc(ref), path),
    onSnapshot: (next, err) => onSnapshot(ref, s => next(snapDoc(s)), e => { err && err(mapErr(e)); }),
    collection: sub => wrapQuery(`${path}/${sub}`)
  };
}
function wrapQuery(path, cons = []) {
  const q = () => query(collection(fs, path), ...cons);
  return {
    path,
    orderBy: (f, dir = "asc") => wrapQuery(path, cons.concat(orderBy(f, dir))),
    limit: n => wrapQuery(path, cons.concat(limit(n))),
    where: (f, op, v) => wrapQuery(path, cons.concat(where(f, op, v))),
    get: async () => snapQuery(await getDocs(q())),
    onSnapshot: (next, err) => onSnapshot(q(), s => next(snapQuery(s)), e => { err && err(mapErr(e)); }),
    doc: id => wrapDoc(`${path}/${id || Math.random().toString(36).slice(2)}`)
  };
}
const dbApi = { doc: p => wrapDoc(p), collection: p => wrapQuery(p) };

/* ---------- arquivos e fotos (guardados no Firestore, sem precisar do Storage pago) ---------- */
const MAX_B64 = 900 * 1024; // documento do Firestore aceita até ~1 MB (PDFs e plantas)
const MAX_IMG = 500 * 1024; // fotos: no máximo ~370 KB cada, para caber mais fotos no 1 GB do plano gratuito
const OK_TYPES = /^(image\/(jpeg|png|webp|gif|bmp)|application\/pdf|audio\/(webm|ogg|mp4|mpeg)|text\/(plain|csv)|application\/(msword|vnd\.ms-excel|vnd\.ms-powerpoint|vnd\.ms-excel\.sheet\.macroEnabled\.12|vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet|presentationml\.presentation)))$/i; // fotos, PDF e, no Social, áudio e documentos
const toDataURL = blob => new Promise((ok, bad) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = bad; r.readAsDataURL(blob); });
async function shrinkImage(blob) {
  let url = await toDataURL(blob);
  if (url.length <= MAX_IMG) return url;
  const bmp = await createImageBitmap(blob);
  for (const [max, q] of [[1600, .75], [1400, .7], [1200, .65], [1000, .6], [800, .55]]) {
    const s = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas"); c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    url = c.toDataURL("image/jpeg", q);
    if (url.length <= MAX_IMG) return url;
  }
  throw { code: "too_large" };
}
const blobCache = new Map();
const assetsApi = {
  upload: async blob => {
    if (!blob || !OK_TYPES.test(String(blob.type || "").split(";")[0])) throw { code: "bad_type" };
    if (blob.size > 40 * 1024 * 1024) throw { code: "too_large" };               // arquivo original acima de 40 MB
    let data;
    if (blob.type && blob.type.startsWith("image/")) data = await shrinkImage(blob);
    else { data = await toDataURL(blob); if (data.length > MAX_B64) throw { code: "too_large" }; }
    const id = "b_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
    blobCache.set(id, data);
    track(setDoc(doc(fs, "blobs", id), { data, type: data.startsWith("data:image/jpeg") ? "image/jpeg" : String(blob.type || "").split(";")[0], size: blob.size || 0, by: auth.currentUser.uid, at: new Date().toISOString() }), "blobs/" + id);
    return { id, url: "", sizeBytes: blob.size, contentType: blob.type };
  },
  delete: async id => { blobCache.delete(id); deleteDoc(doc(fs, "blobs", id)).catch(() => {}); },
  list: async () => ({ assets: [] })
};
async function blobData(id) {
  if (blobCache.has(id)) return blobCache.get(id);
  const s = await getDoc(doc(fs, "blobs", id));
  const d = s.exists() ? s.data().data : "";
  if (d) blobCache.set(id, d);
  return d;
}

/* ---------- download de arquivos (PDF, backup) ---------- */
const downloadsApi = {
  save: async ({ filename, data }) => {
    const blob = data instanceof Blob ? data : new Blob([data]);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    return { status: "saved" };
  }
};

/* ---------- backup ---------- */
const SUBS = ["pda", "obs", "photos", "docs", "projs", "log", "maps"];
async function exportAll({ files = true, onProgress = () => {} } = {}) {
  const out = { app: "fvs-da-obra", version: 1, exportedAt: new Date().toISOString(), docs: {} };
  const put = (p, d) => { out.docs[p] = d; };
  for (const c of ["templates", "folders", "users", "library", "plantas", "projetos", "lixeira"]) {
    onProgress(`Lendo ${c}…`);
    (await getDocs(collection(fs, c))).forEach(d => put(`${c}/${d.id}`, d.data()));
  }
  for (const p of ["config/access", "config/dict", "config/escopo"]) { const s = await getDoc(doc(fs, p)); if (s.exists()) put(p, s.data()); }
  const fvSnap = await getDocs(collection(fs, "fvs")); let i = 0;
  for (const f of fvSnap.docs) {
    onProgress(`Lendo FVs… ${++i}/${fvSnap.size}`);
    put(`fvs/${f.id}`, f.data());
    for (const sub of SUBS) (await getDocs(collection(fs, "fvs", f.id, sub))).forEach(d => put(`fvs/${f.id}/${sub}/${d.id}`, d.data()));
  }
  const gSnap = await getDocs(collection(fs, "gape")); i = 0;
  for (const g of gSnap.docs) {
    onProgress(`Lendo relatórios GAPE… ${++i}/${gSnap.size}`);
    put(`gape/${g.id}`, g.data());
    (await getDocs(collection(fs, "gape", g.id, "itens"))).forEach(d => put(`gape/${g.id}/itens/${d.id}`, d.data()));
  }
  const sSnap = await getDocs(collection(fs, "solos")); i = 0;
  for (const t of sSnap.docs) {
    onProgress(`Lendo trechos de solos… ${++i}/${sSnap.size}`);
    put(`solos/${t.id}`, t.data());
    for (const sub of ["ensaios", "maps", "docs"]) (await getDocs(collection(fs, "solos", t.id, sub))).forEach(d => put(`solos/${t.id}/${sub}/${d.id}`, d.data()));
  }
  (await getDocs(collection(fs, "plmodelos"))).forEach(d => put(`plmodelos/${d.id}`, d.data()));
  const qSnap = await getDocs(collection(fs, "planic")); i = 0;
  for (const q of qSnap.docs) {
    onProgress(`Lendo planilhas de planicidade… ${++i}/${qSnap.size}`);
    put(`planic/${q.id}`, q.data());
    for (const sub of ["lin", "log"]) (await getDocs(collection(fs, "planic", q.id, sub))).forEach(d => put(`planic/${q.id}/${sub}/${d.id}`, d.data()));
  }
  if (files) { onProgress("Lendo fotos e arquivos…"); (await getDocs(collection(fs, "blobs"))).forEach(d => put(`blobs/${d.id}`, d.data())); }
  return out;
}
async function importAll(json, onProgress = () => {}) {
  const all = Object.entries(json.docs || {}).filter(([p]) => p.split("/").length % 2 === 0);
  // Histórico das FVs e registros da lixeira são só de acréscimo: o que já existe no banco fica como está.
  const isAppend = p => /^(fvs|planic)\/[^/]+\/log\//.test(p) || p.startsWith("lixeira/");
  // primeiro os registros principais (FVs, pastas, modelos…), depois o que fica dentro deles (fotos, problemas, PDA…)
  const depth = p => p.split("/").length;
  const entries = all.filter(([p]) => !isAppend(p)).sort((a, b) => depth(a[0]) - depth(b[0])), extra = all.filter(([p]) => isAppend(p));
  const fails = [];
  let batch = writeBatch(fs), lote = [], bytes = 0, done = 0;
  const flush = async () => {
    if (!lote.length) return;
    try { await batch.commit(); }
    catch (e) { // um único registro recusado derruba o lote inteiro: grava um por um e anota só o que falhar
      for (const [p, d] of lote) { try { await setDoc(doc(fs, p), d); } catch (er) { fails.push(p); console.warn("Importação: não gravou", p, er && er.code); } }
    }
    done += lote.length; onProgress(`Importando… ${done}/${all.length}${fails.length ? ` · ${fails.length} não gravado(s)` : ""}`);
    batch = writeBatch(fs); lote = []; bytes = 0;
  };
  for (const [p, d] of entries) {
    const size = JSON.stringify(d).length;
    if (lote.length >= 300 || bytes + size > 6 * 1024 * 1024) await flush();
    batch.set(doc(fs, p), d); lote.push([p, d]); bytes += size;
  }
  await flush();
  for (let i = 0; i < extra.length; i += 40) {
    const part = extra.slice(i, i + 40);
    await Promise.all(part.map(([p, d]) => setDoc(doc(fs, p), d).catch(() => {})));
    done += part.length; onProgress(`Importando… ${done}/${all.length}`);
  }
  return {total: all.length, fails};
}

/* ---------- login e permissões ---------- */
let accessDoc = null, role = "none", current = null, licenca = null, licVencida = null;
/* licença temporária de leitura (liberada por um gestor): licencas/{email} com o prazo em milissegundos */
async function readLic(email) {
  licenca = null; licVencida = null;
  try { const s = await getDoc(doc(fs, "licencas", String(email || "").toLowerCase())); if (s.exists()) { const d = s.data(); if (Number(d.ate) > Date.now()) licenca = d; else licVencida = d; } } catch {}
  return licenca;
}
async function readAccess() {
  const s = await getDoc(doc(fs, "config/access"));
  accessDoc = s.exists() ? s.data() : null;
  return accessDoc;
}
function computeRole(email) {
  const e = String(email || "").toLowerCase();
  if (ADMINS.includes(e)) return "admin";
  const a = accessDoc || {};
  if ((a.editors || []).map(x => x.toLowerCase()).includes(e) || (a.gestores || []).map(x => x.toLowerCase()).includes(e)) return "editor";
  if ((a.viewers || []).map(x => x.toLowerCase()).includes(e)) return "viewer";
  return "none";
}
const profileCache = new Map();
const userApi = {
  id: async () => current.uid,
  isOwner: () => role === "admin",
  // Gestor: além do administrador, quem está na lista "gestores" pode fechar e reabrir FVs.
  isGestor: () => role === "admin" || ((accessDoc && accessDoc.gestores) || []).map(x => String(x).toLowerCase()).includes(String(current.email || "").toLowerCase()),
  canEdit: () => role === "admin" || role === "editor",
  can: name => name === "data.write" ? (role === "admin" || role === "editor") : null,
  me: async () => ({ name: current.displayName || current.email, email: current.email }),
  profiles: async ids => {
    const out = {};
    await Promise.all(ids.map(async id => {
      if (!profileCache.has(id)) { try { const s = await getDoc(doc(fs, "users", id)); profileCache.set(id, s.exists() ? s.data() : {}); } catch { profileCache.set(id, {}); } }
      const p = profileCache.get(id) || {};
      out[id] = { id, name: String(p.apelido || "").trim() || p.name || (p.email ? String(p.email).split("@")[0] : ""), full: p.name || "", foto: p.foto || "", cargo: p.cargo || "" };
    }));
    return out;
  }
};

window.__fb = {
  accessExists: () => !!accessDoc,
  getAccess: async () => ({ editors: [], viewers: [], gestores: [], ...(await readAccess() || {}) }),
  setAccess: async acc => { await setDoc(doc(fs, "config/access"), { editors: acc.editors || [], viewers: acc.viewers || [], gestores: acc.gestores || [], updatedAt: new Date().toISOString(), updatedBy: current.email }, { merge: true }); accessDoc = { ...(accessDoc || {}), editors: acc.editors || [], viewers: acc.viewers || [], gestores: acc.gestores || [] }; },
  // Aprovação manual (para quem não recebe o e-mail de confirmação, como e-mails corporativos).
  pendingUsers: async () => (await getDocs(query(collection(fs, "users"), where("pendente", "==", true)))).docs.map(d => ({ uid: d.id, ...d.data() })),
  approve: async (uid, email, role) => {
    const e = String(email).toLowerCase(), a = { editors: [], viewers: [], ...(await readAccess() || {}) };
    const editors = (a.editors || []).filter(x => x !== e), viewers = (a.viewers || []).filter(x => x !== e);
    (role === "viewers" ? viewers : editors).push(e);
    await setDoc(doc(fs, "config/access"), { editors, viewers, aprovados: { [uid]: e }, updatedAt: new Date().toISOString(), updatedBy: current.email }, { merge: true });
    await setDoc(doc(fs, "users", uid), { pendente: false, aprovadoEm: new Date().toISOString() }, { merge: true });
    await readAccess();
  },
  reject: async uid => { await setDoc(doc(fs, "users", uid), { pendente: false, recusadoEm: new Date().toISOString() }, { merge: true }); },
  revoke: async uid => { await updateDoc(doc(fs, "config/access"), new FieldPath("aprovados", uid), deleteField()); await readAccess(); },
  approvedList: () => Object.entries((accessDoc && accessDoc.aprovados) || {}).map(([uid, email]) => ({ uid, email })),
  exportAll, importAll, blobData,
  signOut: async (why = "saida") => {
    if (window.__beforeSignOut && !(await window.__beforeSignOut(why))) return;
    signOut(auth).then(() => location.reload());
  },
  pending: () => ({ n: pendingN, carry }),
  canEdit: async () => { try { await readAccess(); } catch {} const r = computeRole(current && current.email); return r === "admin" || r === "editor"; },
  email: () => (current && current.email) || "",
  licenca: () => (licenca && Number(licenca.ate) > Date.now() ? licenca : null),
};

const googleBtn = `<button class="gbtn" type="button" id="g-login"><svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>Entrar com Google</button>`;
const msBtn = `<button class="gbtn" type="button" id="g-ms"><svg width="18" height="18" viewBox="0 0 23 23" aria-hidden="true"><path fill="#f35325" d="M1 1h10v10H1z"/><path fill="#81bc06" d="M12 1h10v10H12z"/><path fill="#05a6f0" d="M1 12h10v10H1z"/><path fill="#ffba08" d="M12 12h10v10H12z"/></svg>Entrar com Microsoft (Outlook)</button>`;
const AUTH_MSG = {
  "auth/invalid-credential": "E-mail ou senha incorretos. Se você entra pelo Google ou pela Microsoft, use o botão correspondente.",
  "auth/invalid-login-credentials": "E-mail ou senha incorretos.",
  "auth/wrong-password": "E-mail ou senha incorretos.",
  "auth/user-not-found": "Não existe conta com esse e-mail. Toque em “Criar conta”.",
  "auth/email-already-in-use": "Esse e-mail já tem conta. Use “Entrar” ou o botão (Google/Microsoft) com que você entrou da primeira vez.",
  "auth/weak-password": "A senha precisa ter pelo menos 6 caracteres.",
  "auth/invalid-email": "E-mail inválido.",
  "auth/missing-password": "Digite a senha.",
  "auth/too-many-requests": "Muitas tentativas. Espere alguns minutos e tente de novo.",
  "auth/network-request-failed": "Sem conexão com a internet.",
  "auth/operation-not-allowed": "Esse tipo de login ainda não foi ativado no Firebase (Authentication → Método de login).",
  "auth/account-exists-with-different-credential": "Esse e-mail já entra por outro método. Use o mesmo botão (ou e-mail e senha) da primeira vez.",
  "auth/unauthorized-domain": "Este endereço ainda não foi autorizado no Firebase (Authentication → Configurações → Domínios autorizados).",
  "auth/popup-blocked": "O navegador bloqueou a janela de login. Libere pop-ups e tente de novo."
};
const authMsg = e => AUTH_MSG[e && e.code] || "Não foi possível entrar. Tente de novo.";
const quiet = e => e && (e.code === "auth/popup-closed-by-user" || e.code === "auth/cancelled-popup-request" || e.code === "auth/user-cancelled");
async function popupLogin(provider, mode) {
  try { await signInWithPopup(auth, provider); }
  catch (e) {
    if (e && (e.code === "auth/popup-blocked" || e.code === "auth/operation-not-supported-in-this-environment")) { try { await signInWithRedirect(auth, provider); } catch (e2) { showLogin(mode, authMsg(e2)); } }
    else if (!quiet(e)) showLogin(mode, authMsg(e));
  }
}
let pendingName = "";
function showLogin(mode = "in", msg = "", ok = false) {
  const up = mode === "up";
  let idle = ""; try { idle = sessionStorage.getItem("fvs-idle-out") || ""; } catch {}
  gate(`${idle ? `<p class="auth-msg ok" role="status">Você saiu automaticamente depois de ${esc(idle)} minutos sem usar o sistema. Entre de novo para continuar.</p>` : ""}<p>Entre para ver e preencher as fichas de verificação.</p>
    <div class="auth-btns">${googleBtn}${window.LOGIN_MICROSOFT ? msBtn : ""}</div>
    <div class="auth-or"><span>ou com e-mail e senha</span></div>
    <form id="g-form" class="auth-form" novalidate>
      ${up ? `<input type="text" id="g-name" placeholder="Nome completo (não pode ser alterado depois)" autocomplete="name" required>` : ""}
      <input type="email" id="g-email" placeholder="E-mail" autocomplete="email" inputmode="email" required>
      <input type="password" id="g-pass" placeholder="${up ? "Crie uma senha (mín. 6 caracteres)" : "Senha"}" autocomplete="${up ? "new-password" : "current-password"}" required>
      <button class="btn primary" type="submit" id="g-submit">${up ? "Criar conta" : "Entrar"}</button>
    </form>
    <div class="auth-links">${up ? `<button type="button" class="linkbtn" data-mode="in">Já tenho conta: entrar</button>` : `<button type="button" class="linkbtn" data-mode="up">Criar conta</button><button type="button" class="linkbtn" id="g-forgot">Esqueci a senha</button>`}</div>
    ${msg ? `<p class="auth-msg${ok ? " ok" : ""}">${esc(msg)}</p>` : ""}`);
  $("#g-login").onclick = () => { const p = new GoogleAuthProvider(); p.setCustomParameters({ prompt: "select_account" }); popupLogin(p, mode); };
  const ms = $("#g-ms"); if (ms) ms.onclick = () => { const p = new OAuthProvider("microsoft.com"); p.setCustomParameters({ prompt: "select_account" }); popupLogin(p, mode); };
  document.querySelectorAll("#gate-body [data-mode]").forEach(b => b.onclick = () => { const em = $("#g-email").value; showLogin(b.dataset.mode); $("#g-email").value = em; });
  const fg = $("#g-forgot"); if (fg) fg.onclick = async () => {
    const em = $("#g-email").value.trim(); if (!em) { showLogin("in", "Digite seu e-mail no campo acima e toque de novo em “Esqueci a senha”."); return; }
    try { await sendPasswordResetEmail(auth, em); showLogin("in", `Se existir uma conta com ${em}, enviamos um link para criar uma nova senha. Veja também a caixa de spam.`, true); $("#g-email").value = em; }
    catch (e) { showLogin("in", authMsg(e)); $("#g-email").value = em; }
  };
  $("#g-form").onsubmit = async e => {
    e.preventDefault();
    const em = $("#g-email").value.trim(), pw = $("#g-pass").value, nm = up ? $("#g-name").value.trim() : "";
    if (up && (nm.split(/\s+/).filter(w => w.length > 1).length < 2)) { showLogin("up", "Digite seu nome completo (nome e sobrenome). Ele aparece nos documentos e não pode ser alterado depois; o apelido você escolhe no seu perfil."); $("#g-email").value = em; return; }
    $("#g-submit").disabled = true; $("#g-submit").textContent = "Aguarde…";
    try {
      if (up) {
        pendingName = nm;
        const cr = await createUserWithEmailAndPassword(auth, em, pw);
        await updateProfile(cr.user, { displayName: nm }).catch(() => {});
        setDoc(doc(fs, "users", cr.user.uid), { name: nm, email: cr.user.email }, { merge: true }).catch(() => {});
      } else await signInWithEmailAndPassword(auth, em, pw);
    } catch (err) { showLogin(mode, authMsg(err)); $("#g-email").value = em; if (up && $("#g-name")) $("#g-name").value = nm; }
  };
}
// E-mail ainda não confirmado (contas com senha ou Microsoft): pede a confirmação antes de liberar.
let verifySent = false, asked = false;
const codeOf = u => u.uid.replace(/[^a-z0-9]/gi, "").slice(0, 6).toUpperCase();
// Aprovado manualmente: a lista de acesso só fica legível depois que o administrador aprova esta conta.
async function isApproved(u) {
  try { const a = await readAccess(); return !!(a && a.aprovados && String(a.aprovados[u.uid] || "").toLowerCase() === String(u.email).toLowerCase()); }
  catch { accessDoc = null; return false; }
}
async function showVerify(u, msg = "", ok = false) {
  if (!verifySent) { verifySent = true; try { await sendEmailVerification(u); } catch (e) { if (!msg) msg = e && e.code === "auth/too-many-requests" ? "Já enviamos o link há pouco. Veja a caixa de entrada e o spam." : ""; } }
  gate(`<p>Para proteger o sistema, confirme o seu e-mail.</p>
    <p>Enviamos um link para <b>${esc(u.email)}</b>. Abra o e-mail (veja também o <b>spam</b>), toque no link e depois volte aqui.</p>
    <button class="btn primary" type="button" id="g-verified">Já confirmei</button>
    <div class="auth-links"><button type="button" class="linkbtn" id="g-resend">Reenviar e-mail</button><button type="button" class="linkbtn" id="g-other">Sair / outra conta</button></div>
    <div class="auth-or"><span>não chegou o e-mail?</span></div>
    ${asked ? `<p>Pedido enviado. Mostre este código ao administrador:</p><p class="auth-code">${codeOf(u)}</p><p style="font-size:12.5px">Depois que ele aprovar, toque abaixo.</p><button class="btn" type="button" id="g-approved">Já fui aprovado</button>`
      : `<p style="font-size:13px">O administrador pode liberar sua conta sem o e-mail.</p><button class="btn" type="button" id="g-ask">Pedir aprovação ao administrador</button>`}
    ${msg ? `<p class="auth-msg${ok ? " ok" : ""}">${esc(msg)}</p>` : ""}`);
  const ask = $("#g-ask"); if (ask) ask.onclick = async () => {
    ask.disabled = true;
    try { await setDoc(doc(fs, "users", u.uid), { email: u.email, name: u.displayName || pendingName || "", pendente: true, codigo: codeOf(u), pedidoEm: new Date().toISOString() }, { merge: true }); asked = true; showVerify(u); }
    catch { ask.disabled = false; showVerify(u, "Não foi possível enviar o pedido. Verifique a internet e tente de novo."); }
  };
  const ap = $("#g-approved"); if (ap) ap.onclick = async () => { if (await isApproved(u)) enter(u); else showVerify(u, "Ainda não aprovado. Confirme com o administrador e tente de novo."); };
  $("#g-verified").onclick = async () => {
    try { await u.reload(); } catch {}
    if (auth.currentUser && auth.currentUser.emailVerified) { await auth.currentUser.getIdToken(true).catch(() => {}); enter(auth.currentUser); }
    else showVerify(u, "Ainda não aparece como confirmado. Toque no link do e-mail e tente de novo.");
  };
  $("#g-resend").onclick = async () => {
    try { await sendEmailVerification(u); showVerify(u, "E-mail reenviado.", true); }
    catch (e) { showVerify(u, e && e.code === "auth/too-many-requests" ? "Espere alguns minutos antes de pedir outro e-mail." : authMsg(e)); }
  };
  $("#g-other").onclick = () => window.__fb.signOut();
}
function userBox(u) {
  const b = $("#userbox"); if (!b) return;
  b.innerHTML = `${u.photoURL ? `<img src="${esc(u.photoURL)}" alt="" referrerpolicy="no-referrer">` : ""}<span>${esc((u.displayName || u.email || "").split(" ")[0])}</span><button type="button" id="g-logout">Sair</button>`;
  $("#g-logout").onclick = () => window.__fb.signOut();
}

getRedirectResult(auth).catch(e => { if (!quiet(e)) showLogin("in", authMsg(e)); });
let resolved = false;
async function enter(u) {
  current = u;
  waitForPendingWrites(fs).then(() => { carry = false; emitPending(); }).catch(() => {});
  setTimeout(emitPending, 1500);
  try { sessionStorage.removeItem("fvs-idle-out"); } catch {}
  gate(`<p>Entrando como <b>${esc(u.email)}</b>…</p>`);
  const nm = u.displayName || pendingName;
  // o nome completo é gravado uma vez só (no cadastro); depois não muda
  getDoc(doc(fs, "users", u.uid)).then(sn => { const has = sn.exists() && String((sn.data() || {}).name || "").trim();
    return setDoc(doc(fs, "users", u.uid), { ...(nm && !has ? { name: nm } : {}), email: u.email, photo: u.photoURL || "", lastSeen: new Date().toISOString(), pendente: false }, { merge: true }); }).catch(() => {});
  try { await readAccess(); } catch { accessDoc = null; }
  role = computeRole(u.email);
  if (role === "none" && await readLic(u.email)) role = "viewer";
  if (role === "none" && licVencida) {
    gate(`<p>A sua licença temporária para ver o sistema terminou em <b>${esc(new Date(Number(licVencida.ate)).toLocaleString("pt-BR"))}</b>.</p><p>Se precisar de mais tempo, peça ao gestor que liberou para renovar.</p><button class="gbtn" type="button" id="g-other">Entrar com outra conta</button>`);
    $("#g-other").onclick = () => window.__fb.signOut();
    return;
  }
  if (role === "none") {
    gate(`<p>O e-mail <b>${esc(u.email)}</b> ainda não tem acesso ao sistema.</p><p>Peça ao administrador para liberar seu e-mail na tela <b>Gestão</b>.</p><button class="gbtn" type="button" id="g-other">Entrar com outra conta</button>`);
    $("#g-other").onclick = () => window.__fb.signOut();
    return;
  }
  userBox(u); hideGate();
  if (!resolved) { resolved = true; window.__fbResolve({ db: dbApi, user: userApi, assets: role === "viewer" ? null : assetsApi, downloads: downloadsApi }); }
}
onAuthStateChanged(auth, u => {
  if (!u) { if (resolved) location.reload(); else showLogin(); return; }
  if (!u.email) { gate(`<p>Essa conta não informou um e-mail. Entre de outra forma.</p><button class="gbtn" type="button" id="g-other">Voltar</button>`); $("#g-other").onclick = () => window.__fb.signOut(); return; }
  if (!u.emailVerified) {
    isApproved(u).then(ok => {
      if (ok) return enter(u);
      getDoc(doc(fs, "users", u.uid)).then(s => { if (s.exists() && s.data().pendente) asked = true; }).catch(() => {}).finally(() => showVerify(u));
    });
    return;
  }
  enter(u);
});
