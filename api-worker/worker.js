const MIDTRANS_SANDBOX_BASE = "https://api.sandbox.midtrans.com";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

async function sha512Hex(text) {
  const buf = await crypto.subtle.digest("SHA-512", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function supabaseRpc(env, fnName, args) {
  const sbUrl = String(env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const sbKey = String(env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!sbUrl || !sbKey) {
    throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
  }
  const res = await fetch(`${sbUrl}/rest/v1/rpc/${fnName}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: sbKey,
      Authorization: `Bearer ${sbKey}`,
    },
    body: JSON.stringify(args),
  });
  const txt = await res.text();
  if (!res.ok) throw new Error(`Supabase RPC ${fnName} (${res.status}): ${txt}`);
  try {
    return txt ? JSON.parse(txt) : null;
  } catch {
    return txt;
  }
}

async function createPayment(req, env) {
  const serverKey = String(env.MIDTRANS_SERVER_KEY || "").trim();
  if (!serverKey) {
    return jsonResponse({ error: "MIDTRANS_SERVER_KEY missing" }, 500);
  }
  const body = await req.json().catch(() => ({}));
  const orderId = String(body.order_id || "").trim();
  const method = String(body.method || "qris").toLowerCase();
  const grossAmount = Math.round(Number(body.gross_amount ?? body.amount ?? 0));
  if (!orderId || grossAmount <= 0) {
    return jsonResponse({ error: "order_id and positive amount required" }, 400);
  }

  const payload =
    method === "dana"
      ? {
          payment_type: "dana",
          transaction_details: { order_id: orderId, gross_amount: grossAmount },
          dana: {
            callback_url:
              body.callback_url ||
              `https://coffeshop.naixantech.workers.dev/?order_id=${encodeURIComponent(orderId)}`,
          },
        }
      : {
          payment_type: "qris",
          transaction_details: { order_id: orderId, gross_amount: grossAmount },
          qris: { acquirer: "gopay" },
        };

  const r = await fetch(`${MIDTRANS_SANDBOX_BASE}/v2/charge`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Basic ${btoa(`${serverKey}:`)}`,
    },
    body: JSON.stringify(payload),
  });
  const data = await r.json().catch(() => ({}));
  const validMidtrans = r.ok && (!data.status_code || ["200", "201", "202"].includes(String(data.status_code)));
  if (!validMidtrans) {
    return jsonResponse({ error: "Midtrans error", detail: data }, r.ok ? 400 : r.status);
  }

  const action = Array.isArray(data.actions)
    ? data.actions.find((a) => a.name === "generate-qr-code" || a.name === "generate-qr-code-v2") || data.actions[0]
    : null;

  return jsonResponse({
    ok: true,
    order_id: data.order_id || orderId,
    transaction_status: data.transaction_status || "pending",
    qr_string: data.qr_string || null,
    qr_url: action?.url || null,
    redirect_url: data.redirect_url || null,
    raw: data,
  });
}

async function midtransWebhook(req, env) {
  const serverKey = String(env.MIDTRANS_SERVER_KEY || "").trim();
  if (!serverKey) {
    return jsonResponse({ error: "MIDTRANS_SERVER_KEY missing" }, 500);
  }
  const p = await req.json().catch(() => null);
  if (!p?.order_id || !p?.status_code || !p?.gross_amount || !p?.signature_key) {
    return jsonResponse({ error: "Invalid payload" }, 400);
  }
  const expected = await sha512Hex(`${p.order_id}${p.status_code}${p.gross_amount}${serverKey}`);
  if (expected !== String(p.signature_key).toLowerCase()) {
    return jsonResponse({ error: "Invalid signature" }, 401);
  }
  const tx = String(p.transaction_status || "").toLowerCase();
  const fraud = String(p.fraud_status || "").toLowerCase();
  const paid = (tx === "settlement" || (tx === "capture" && fraud !== "challenge")) && fraud !== "deny";

  if (paid) {
    await supabaseRpc(env, "mark_order_paid", {
      p_order_id: String(p.order_id),
      p_payment_ref: String(p.transaction_id || p.order_id),
      p_payment_method: String(p.payment_type || "midtrans"),
    });
  }
  return jsonResponse({ ok: true, order_id: p.order_id, transaction_status: tx, paid });
}

async function orderStatus(req, env) {
  const orderId = String(new URL(req.url).searchParams.get("order_id") || "").trim();
  if (!orderId) return jsonResponse({ error: "order_id required" }, 400);
  const res = await supabaseRpc(env, "web_order_status", { p_id: orderId });
  const row = Array.isArray(res) ? res[0] : res;
  return jsonResponse({
    ok: true,
    order_id: orderId,
    paid: Boolean(row?.paid),
    status: row?.status || (row?.paid ? "Lunas" : "Menunggu Pembayaran"),
    data: row || null,
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    try {
      const { pathname } = new URL(request.url);
      if (request.method === "POST" && pathname === "/api/payment/create") return await createPayment(request, env);
      if (request.method === "POST" && pathname === "/api/midtrans/webhook") return await midtransWebhook(request, env);
      if (request.method === "GET" && pathname === "/api/order/status") return await orderStatus(request, env);
      return new Response("Worker OK", { status: 200, headers: CORS_HEADERS });
    } catch (err) {
      return jsonResponse({ error: err?.message || "Internal Worker Error" }, 500);
    }
  },
};
