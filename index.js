// Servidor do CLoudd (Firebase Cloud Functions, Node 20)
// 1) ai: recebe o pedido do app, confere o login e chama o Gemini com A SUA chave (a chave nunca vai no app)
// 2) stripeWebhook: quando alguém paga, marca a conta como Pro
const { onRequest } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const admin = require('firebase-admin');
admin.initializeApp();
const db = admin.firestore();

const GEMINI = defineSecret('GEMINI_KEY');
const STRIPE = defineSecret('STRIPE_KEY');
const WHSEC = defineSecret('STRIPE_WHSEC');

const LIMITE_GRATIS = 50;   // pedidos por dia no plano grátis
const LIMITE_PRO = 400;     // pedidos por dia no Pro

exports.ai = onRequest({ secrets: [GEMINI], cors: true, timeoutSeconds: 300, memory: '512MiB' }, async (req, res) => {
  try {
    const tok = (req.headers.authorization || '').replace('Bearer ', '');
    const u = await admin.auth().verifyIdToken(tok);
    const plan = (await db.doc(`plans/${u.uid}`).get()).data() || {};
    const pro = !!plan.pro && (!plan.until || plan.until > Date.now());
    const ref = db.doc(`usage/${u.uid}_${new Date().toISOString().slice(0, 10)}`);
    const n = ((await ref.get()).data() || { n: 0 }).n;
    if (n >= (pro ? LIMITE_PRO : LIMITE_GRATIS)) return res.status(429).json({ error: 'limite diário' });
    await ref.set({ n: n + 1 });

    const input = req.body.input;
    const msgs = typeof input === 'string' ? [{ role: 'user', content: input }] : input;
    const contents = msgs.map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: typeof m.content === 'string' ? m.content : (m.content || []).filter(x => x.type === 'text').map(x => x.text).join('\n') }]
    }));
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent', {
      method: 'POST',
      headers: { 'x-goog-api-key': GEMINI.value(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents, generationConfig: { maxOutputTokens: 32000 } })
    });
    const j = await r.json();
    if (!r.ok) return res.status(502).json({ error: (j.error && j.error.message) || 'erro do Gemini' });
    const c = j.candidates[0];
    res.json({ text: (c.content.parts || []).map(p => p.text || '').join(''), truncated: c.finishReason === 'MAX_TOKENS' });
  } catch (e) {
    res.status(401).json({ error: String(e.message || e) });
  }
});

exports.stripeWebhook = onRequest({ secrets: [STRIPE, WHSEC] }, async (req, res) => {
  const stripe = require('stripe')(STRIPE.value());
  let ev;
  try { ev = stripe.webhooks.constructEvent(req.rawBody, req.headers['stripe-signature'], WHSEC.value()); }
  catch (e) { return res.status(400).send('assinatura inválida'); }
  const o = ev.data.object;
  if (ev.type === 'checkout.session.completed' && o.client_reference_id) {
    await db.doc(`plans/${o.client_reference_id}`).set({ pro: true, until: 0, customer: o.customer || null, sub: o.subscription || null }, { merge: true });
  }
  if (ev.type === 'customer.subscription.deleted') {
    const q = await db.collection('plans').where('customer', '==', o.customer).get();
    q.forEach(d => d.ref.set({ pro: false }, { merge: true }));
  }
  res.json({ ok: true });
});
