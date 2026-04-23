import { SlideRoom } from "./durable.js";
import QRCode from "qrcode";

export { SlideRoom };

const SESSION_NAME = "global";
const ADMIN_PREFIX = "/admin";
const VIEWER_PREFIX = "/viewer";
const CONTROL_PREFIX = "/control";

function sanitizeAccessCode(value) {
  if (typeof value !== "string") {
    return "";
  }

  return value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 64);
}

function createRoomStub(env) {
  const id = env.ROOM.idFromName(SESSION_NAME);
  return env.ROOM.get(id);
}

async function routeToRoom(request, env) {
  const stub = createRoomStub(env);
  return stub.fetch(request);
}

function rewriteAssetRequest(request, pathname) {
  const url = new URL(request.url);
  url.pathname = pathname;
  url.search = "";

  return new Request(url.toString(), request);
}

function stripPrefix(pathname, prefix) {
  if (!pathname.startsWith(prefix)) {
    return null;
  }

  const stripped = pathname.slice(prefix.length);
  return stripped || "/";
}

function rewriteScopedAssetRequest(request, prefix, pathname) {
  const assetPath = stripPrefix(pathname, prefix);
  if (!assetPath) {
    return null;
  }

  return rewriteAssetRequest(request, assetPath);
}

function extractAccessCode(url) {
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  if (rawQuery && !rawQuery.includes("=")) {
    return decodeURIComponent(rawQuery);
  }

  return url.searchParams.get("code") ?? "";
}

async function verifyAccessCode(request, env, code, statePathname) {
  const url = new URL(request.url);
  url.pathname = statePathname;
  url.search = "";

  if (code) {
    url.search = `?${encodeURIComponent(code)}`;
  }

  const response = await routeToRoom(new Request(url.toString(), {
    headers: request.headers,
    method: "GET",
  }), env);

  return response.ok;
}

async function handleUpload(request, env) {
  const form = await request.formData();
  const file = form.get("file");

  if (!(file instanceof File)) {
    return Response.json(
      { error: "Attach a PDF file in the `file` field." },
      { status: 400 },
    );
  }

  const contentType = file.type || "application/pdf";
  if (contentType !== "application/pdf") {
    return Response.json({ error: "Only PDF uploads are supported." }, {
      status: 400,
    });
  }

  const key = `${SESSION_NAME}/${Date.now()}-${crypto.randomUUID()}.pdf`;
  const uploadedAt = Date.now();

  await env.SLIDES.put(key, file.stream(), {
    httpMetadata: {
      cacheControl: "public, max-age=31536000, immutable",
      contentDisposition: `inline; filename="${file.name.replace(/"/g, "")}"`,
      contentType: "application/pdf",
    },
  });

  return Response.json({
    fileName: file.name,
    key,
    uploadedAt,
  });
}

async function handleControllerQr(request, url) {
  const code = sanitizeAccessCode(url.searchParams.get("code") ?? "");
  if (!code) {
    return new Response("Missing code", { status: 400 });
  }

  const controllerUrl = new URL("/control", request.url);
  controllerUrl.search = `?${encodeURIComponent(code)}`;

  const svg = await QRCode.toString(controllerUrl.toString(), {
    errorCorrectionLevel: "M",
    margin: 1,
    type: "svg",
    width: 256,
  });

  return new Response(svg, {
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "image/svg+xml; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function handlePdfByKey(request, env, key) {
  const object = await env.SLIDES.get(key, {
    onlyIf: request.headers,
    range: request.headers,
  });

  if (object === null) {
    return new Response("Not found", { status: 404 });
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("x-content-type-options", "nosniff");

  return new Response("body" in object ? object.body : undefined, {
    headers,
    status: "body" in object ? 200 : 412,
  });
}

async function handleAdminPdf(request, env, url) {
  const key = url.pathname.slice("/admin/pdf/".length);
  return handlePdfByKey(request, env, key);
}

async function handleViewerPdf(request, env, url) {
  const isAuthorized = await verifyAccessCode(
    request,
    env,
    extractAccessCode(url),
    "/viewer/state",
  );

  if (!isAuthorized) {
    return new Response("Forbidden", { status: 403 });
  }

  const key = url.pathname.slice("/viewer/pdf/".length);
  return handlePdfByKey(request, env, key);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/") {
      return env.ASSETS.fetch(rewriteAssetRequest(request, "/index.html"));
    }

    if (url.pathname === "/admin") {
      return env.ASSETS.fetch(rewriteAssetRequest(request, "/admin.html"));
    }

    if (url.pathname === "/admin/control-qr.svg") {
      return handleControllerQr(request, url);
    }

    if (url.pathname === "/control") {
      return env.ASSETS.fetch(rewriteAssetRequest(request, "/control.html"));
    }

    if (
      url.pathname === "/admin/ws" ||
      url.pathname === "/viewer/ws" ||
      url.pathname === "/control/ws" ||
      url.pathname === "/admin/state" ||
      url.pathname === "/viewer/state" ||
      url.pathname === "/control/state"
    ) {
      return routeToRoom(request, env);
    }

    if (url.pathname.startsWith("/admin/pdf/")) {
      return handleAdminPdf(request, env, url);
    }

    if (url.pathname.startsWith("/viewer/pdf/")) {
      return handleViewerPdf(request, env, url);
    }

    if (url.pathname === "/admin/upload") {
      if (request.method !== "POST") {
        return new Response("Method not allowed", {
          headers: { Allow: "POST" },
          status: 405,
        });
      }

      return handleUpload(request, env);
    }

    if (
      url.pathname === "/admin/app.js" ||
      url.pathname === "/admin/style.css" ||
      url.pathname.startsWith("/admin/vendor/")
    ) {
      const assetRequest = rewriteScopedAssetRequest(request, ADMIN_PREFIX, url.pathname);
      return assetRequest
        ? env.ASSETS.fetch(assetRequest)
        : new Response("Not found", { status: 404 });
    }

    if (
      url.pathname === "/viewer/app.js" ||
      url.pathname === "/viewer/style.css" ||
      url.pathname.startsWith("/viewer/vendor/")
    ) {
      const assetRequest = rewriteScopedAssetRequest(request, VIEWER_PREFIX, url.pathname);
      return assetRequest
        ? env.ASSETS.fetch(assetRequest)
        : new Response("Not found", { status: 404 });
    }

    if (
      url.pathname === "/control/control.js" ||
      url.pathname === "/control/style.css"
    ) {
      const assetRequest = rewriteScopedAssetRequest(request, CONTROL_PREFIX, url.pathname);
      return assetRequest
        ? env.ASSETS.fetch(assetRequest)
        : new Response("Not found", { status: 404 });
    }

    return new Response("Not found", { status: 404 });
  },
};
