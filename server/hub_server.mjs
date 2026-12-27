// 轻量独立插件分发 HTTP 后端（零外部依赖）：提供扩展目录、图标与 .codaplugin 包下载及校验和。

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAppleDrmService } from "./apple_music_drm.mjs";
import { createSodaDrmService } from "./soda_music_drm.mjs";
import { buildAllPlugins } from "../scripts/build_plugins.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");
const DIST_DIR = path.join(ROOT, "dist");
const PACKAGES_DIR = path.join(DIST_DIR, "packages");
const ICONS_DIR = path.join(DIST_DIR, "icons");

const HOST = process.env.HOST || "0.0.0.0";
const PORT = Number(process.env.PORT || 47900);

function ensureBuilt() {
  if (!fs.existsSync(path.join(DIST_DIR, "catalog.json"))) {
    buildAllPlugins();
  }
}

function readCatalogForBase(baseUrl) {
  ensureBuilt();
  let raw;
  try {
    raw = JSON.parse(
      fs.readFileSync(path.join(DIST_DIR, "catalog.json"), "utf8"),
    );
  } catch (error) {
    throw new Error(`catalog.json 解析失败: ${error.message}`);
  }
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const plugins = (raw.plugins || []).map((item) => {
    const pkgPath = String(item.url || `packages/${item.id}.codaplugin`);
    const iconPath = String(item.iconUrl || "");
    return {
      ...item,
      url: /^https?:\/\//i.test(pkgPath)
        ? pkgPath
        : `${cleanBase}/${pkgPath.replace(/^\/+/, "")}`,
      iconUrl: iconPath
        ? /^https?:\/\//i.test(iconPath)
          ? iconPath
          : `${cleanBase}/${iconPath.replace(/^\/+/, "")}`
        : "",
    };
  });
  return { ...raw, plugins };
}

function resolveRequestBaseUrl(req, env = process.env, port = PORT) {
  const publicBaseUrl = String(env.PUBLIC_BASE_URL || "")
    .trim()
    .replace(/\/+$/, "");
  if (publicBaseUrl) return publicBaseUrl;
  const proto =
    String(req.headers["x-forwarded-proto"] || "http")
      .split(",")[0]
      .trim() || "http";
  const host = String(
    req.headers["x-forwarded-host"] || req.headers.host || `127.0.0.1:${port}`,
  )
    .split(",")[0]
    .trim();
  return `${proto}://${host}`;
}

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Expose-Headers", "Accept-Ranges, Content-Length, Content-Range");
}

function sendJson(res, status, payload) {
  setCors(res);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-cache",
  });
  res.end(JSON.stringify(payload, null, 2));
}

function sendStaticFile(res, filePath, contentType, cacheControl) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    sendJson(res, 404, { error: "请求的资源不存在" });
    return;
  }
  const data = fs.readFileSync(filePath);
  setCors(res);
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": data.length,
    "Cache-Control": cacheControl,
  });
  res.end(data);
}

export function createHubServer(options = {}) {
  const env = options.env || process.env;
  const port = Number(env.PORT || PORT);
  const drmService =
    options.drmService !== undefined
      ? options.drmService
      : createAppleDrmService({ env });
  const sodaDrmService =
    options.sodaDrmService !== undefined
      ? options.sodaDrmService
      : createSodaDrmService({ env });
  // 重新生成部署目录，撤销配置后也不能留下旧的授权域名。
  if (!options.skipBuild) buildAllPlugins("", { env });
  const resolveBase = (req) => resolveRequestBaseUrl(req, env, port);
  return http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      setCors(res);
      res.writeHead(204);
      res.end();
      return;
    }

    const urlObj = new URL(
      req.url || "/",
      `http://${req.headers.host || "127.0.0.1"}`,
    );
    const pathname = urlObj.pathname;
    if (drmService && pathname.startsWith("/api/itunes/drm/")) {
      try {
        await drmService.handle(req, res, pathname, urlObj, resolveBase);
      } catch (error) {
        if (!res.headersSent) {
          sendJson(res, 502, {
            error: "decrypt_failed",
            code: "decrypt_failed",
            message: "Apple Music 音频解码服务异常",
          });
        } else {
          res.destroy();
        }
      }
      return;
    }
    if (sodaDrmService && pathname.startsWith("/api/qishui/drm/")) {
      try {
        await sodaDrmService.handle(req, res, pathname, urlObj, resolveBase);
      } catch (error) {
        if (!res.headersSent) {
          sendJson(res, 502, {
            error: "decrypt_failed",
            code: "decrypt_failed",
            message: "汽水音乐音频解码服务异常",
          });
        } else {
          res.destroy();
        }
      }
      return;
    }
    if (pathname === "/health" || pathname === "/api/health") {
      const cat = readCatalogForBase(resolveBase(req));
      sendJson(res, 200, {
        ok: true,
        name: "audio-plugin-pack",
        version: cat.version || "1.0.0",
        pluginCount: cat.plugins.length,
        catalogUrl: `${resolveBase(req)}/catalog.json`,
        appleDrm: drmService && typeof drmService.status === "function"
          ? drmService.status()
          : { enabled: false },
        qishuiDrm: sodaDrmService && typeof sodaDrmService.status === "function"
          ? sodaDrmService.status()
          : { enabled: false },
      });
      return;
    }

    if (
      pathname === "/" ||
      pathname === "/catalog.json" ||
      pathname === "/api/v1/catalog"
    ) {
      const cat = readCatalogForBase(resolveBase(req));
      sendJson(res, 200, cat);
      return;
    }

    const pkgMatch = /^\/packages\/([a-z0-9._-]+\.codaplugin)$/i.exec(pathname);
    if (pkgMatch) {
      const safeName = path.basename(pkgMatch[1]);
      sendStaticFile(
        res,
        path.join(PACKAGES_DIR, safeName),
        "application/zip",
        "public, max-age=300",
      );
      return;
    }

    const iconMatch = /^\/icons\/([a-z0-9._-]+\.png)$/i.exec(pathname);
    if (iconMatch) {
      const safeName = path.basename(iconMatch[1]);
      sendStaticFile(
        res,
        path.join(ICONS_DIR, safeName),
        "image/png",
        "public, max-age=86400",
      );
      return;
    }

    sendJson(res, 404, { error: `接口不存在: ${pathname}` });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const server = createHubServer();
  server.listen(PORT, HOST, () => {
    console.log(
      `[audio-plugin-pack] 插件分发后端已启动: http://${HOST === "0.0.0.0" ? "127.0.0.1" : HOST}:${PORT}/catalog.json`,
    );
  });
}
