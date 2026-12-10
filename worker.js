const MIDTRANS_SANDBOX_BASE = "https://api.sandbox.midtrans.com";

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      ...extraHeaders,
    },
  });
}

function midtransAuthHeader(serverKey) {
  const token = btoa(`${serverKey}:`);
  return `Basic ${token}`;
}

async function sha512Hex(rawText) {
  const encoded = new TextEncoder().encode(rawText);
  const hashBuffer = await crypto.subtle.digest("SHA-512", encoded);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function supabaseRpc(env, fnName, args) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
  }
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${fnName}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
    },
    body: JSON.stringify(args),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  if (!res.ok) {
    throw new Error(`Supabase RPC ${fnName} failed (${res.status}): ${text}`);
  }
  return parsed;
}

async function handleCreatePayment(request, env) {
  if (!env.MIDTRANS_SERVER_KEY) {
    return jsonResponse({ error: "MIDTRANS_SERVER_KEY is not configured" }, 500);
  }

  const body = await request.json().catch(() => ({}));
  const orderId = String(body.order_id || "").trim();
  const method = String(body.method || "qris").toLowerCase();
  const grossAmount = Math.round(Number(body.gross_amount || 0));

  if (!orderId || grossAmount <= 0) {
    return jsonResponse({ error: "order_id and positive gross_amount are required" }, 400);
  }

  let chargePayload;
  if (method === "dana") {
    chargePayload = {
      payment_type: "dana",
      transaction_details: {
        order_id: orderId,
        gross_amount: grossAmount,
      },
      dana: {
        callback_url:
          body.callback_url ||
          `https://coffeshop.naixantech.workers.dev/?order_id=${encodeURIComponent(orderId)}`,
      },
    };
  } else {
    chargePayload = {
      payment_type: "qris",
      transaction_details: {
        order_id: orderId,
        gross_amount: grossAmount,
      },
      qris: {
        acquirer: "gopay",
      },
    };
  }

  const midtransRes = await fetch(`${MIDTRANS_SANDBOX_BASE}/v2/charge`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: midtransAuthHeader(env.MIDTRANS_SERVER_KEY),
    },
    body: JSON.stringify(chargePayload),
  });

  const midtransData = await midtransRes.json().catch(() => ({}));
  if (!midtransRes.ok) {
    return jsonResponse(
      { error: "Midtrans charge failed", detail: midtransData },
      midtransRes.status
    );
  }

  const qrAction = Array.isArray(midtransData.actions)
    ? midtransData.actions.find((a) => a.name === "generate-qr-code") || midtransData.actions[0]
    : null;

  return jsonResponse({
    ok: true,
    order_id: midtransData.order_id || orderId,
    transaction_status: midtransData.transaction_status || "pending",
    qr_string: midtransData.qr_string || null,
    qr_url: qrAction?.url || null,
    redirect_url: midtransData.redirect_url || null,
    raw: midtransData,
  });
}

async function handleMidtransWebhook(request, env) {
  if (!env.MIDTRANS_SERVER_KEY) {
    return jsonResponse({ error: "MIDTRANS_SERVER_KEY is not configured" }, 500);
  }

  const payload = await request.json().catch(() => null);
  if (
    !payload ||
    !payload.order_id ||
    !payload.status_code ||
    !payload.gross_amount ||
    !payload.signature_key
  ) {
    return jsonResponse({ error: "Invalid Midtrans notification payload" }, 400);
  }

  const expectedSignature = await sha512Hex(
    `${payload.order_id}${payload.status_code}${payload.gross_amount}${env.MIDTRANS_SERVER_KEY}`
  );

  if (expectedSignature !== String(payload.signature_key).toLowerCase()) {
    return jsonResponse({ error: "Invalid signature key" }, 401);
  }

  const txStatus = String(payload.transaction_status || "").toLowerCase();
  const fraudStatus = String(payload.fraud_status || "").toLowerCase();
  const isPaid =
    (txStatus === "settlement" || (txStatus === "capture" && fraudStatus !== "challenge")) &&
    fraudStatus !== "deny";

  if (isPaid) {
    await supabaseRpc(env, "mark_order_paid", {
      p_order_id: String(payload.order_id),
      p_payment_ref: String(payload.transaction_id || payload.order_id),
      p_payment_method: String(payload.payment_type || "midtrans"),
    });
  }

  return jsonResponse({
    ok: true,
    order_id: payload.order_id,
    transaction_status: txStatus,
    paid: isPaid,
  });
}

async function handleOrderStatus(request, env) {
  const url = new URL(request.url);
  const orderId = String(url.searchParams.get("order_id") || "").trim();
  if (!orderId) {
    return jsonResponse({ error: "order_id is required" }, 400);
  }

  const result = await supabaseRpc(env, "web_order_status", {
    p_order_id: orderId,
  });

  const row = Array.isArray(result) ? result[0] : result;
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
      return jsonResponse({}, 204);
    }

    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/api/payment/create") {
      return handleCreatePayment(request, env);
    }

    if (request.method === "POST" && url.pathname === "/api/midtrans/webhook") {
      return handleMidtransWebhook(request, env);
    }

    if (request.method === "GET" && url.pathname === "/api/order/status") {
      return handleOrderStatus(request, env);
    }

    if (env.ASSETS && typeof env.ASSETS.fetch === "function") {
      return env.ASSETS.fetch(request);
    }

    return new Response("Not found", { status: 404 });
  },
};
