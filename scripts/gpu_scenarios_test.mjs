// Boot the built demo in Chromium (WebGPU on Mesa lavapipe) while pretending to
// be weaker GPUs: adapter limits and features are masked before the page asks
// for them, so the device really is created without them.
//
//   node scripts/gpu_scenarios_test.mjs <dist> <outDir> [scenario...]
import { readdirSync } from "node:fs";
import { createServer } from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { chromium } from "playwright";

const [dist, outDir, ...only] = process.argv.slice(2);

// Values from the reported Adreno 6xx log.
const ADRENO = {
  maxUniformBuffersPerShaderStage: 12, maxInterStageShaderVariables: 16,
  maxVertexAttributes: 16, maxStorageBuffersPerShaderStage: 16,
  maxStorageBuffersInVertexStage: 16, maxStorageBuffersInFragmentStage: 16,
  maxDynamicUniformBuffersPerPipelineLayout: 10,
  maxDynamicStorageBuffersPerPipelineLayout: 8,
  maxComputeWorkgroupStorageSize: 16384,
};
const SCENARIOS = {
  "desktop": { limits: {}, hide: [], required: true },
  // Celeron N4500 Chromebook: screen size only. Its real GPU limits are unknown
  // here; CI adds the 2-core / 4 GB constraint in a separate step.
  "chromebook-n4500": { limits: {}, hide: [], size: [1366, 768], required: true },
  "chromebook-adreno6xx": { limits: ADRENO, hide: ["float32-filterable"], size: [1366, 768], required: true },
  "no-float32-filter-or-blend": { limits: {}, hide: ["float32-filterable", "float32-blendable"], required: true },
  "low-memory-gpu": {
    limits: { ...ADRENO, maxBufferSize: 268435456, maxStorageBufferBindingSize: 134217728, maxTextureArrayLayers: 256 },
    hide: ["float32-filterable"],
    size: [1280, 720], required: true },
  // Informational: which missing feature alone stops an Adreno-like GPU.
  "no-bc-compression": { limits: {}, hide: ["texture-compression-bc", "texture-compression-bc-sliced-3d"], required: false },
  "no-rg11b10-render": { limits: {}, hide: ["rg11b10ufloat-renderable"], required: false },
  // Informational: below what desktop GL 4.3 needs, expected not to start.
  "webgpu-default-limits": { limits: { maxTextureDimension2D: 8192, maxComputeInvocationsPerWorkgroup: 256 },
                             hide: ["float32-filterable"], required: false },
};

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml" };
const server = createServer(async (req, res) => {
  let path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (path === "/") path = "/index.html";
  try {
    const body = await readFile(join(resolve(dist), path));
    res.writeHead(200, { "Content-Type": TYPES[extname(path)] || "application/octet-stream",
      "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" });
    res.end(body);
  } catch { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(4180, r));
await mkdir(outDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const summary = [];

for (const [name, s] of Object.entries(SCENARIOS)) {
  if (only.length && !only.includes(name)) continue;
  const lines = [];
  // Without this Chromium's Vulkan loader picks its bundled SwiftShader.
  const icd = "/usr/share/vulkan/icd.d/" + readdirSync("/usr/share/vulkan/icd.d").find((f) => f.startsWith("lvp_icd"));
  const env = { ...process.env, VK_ICD_FILENAMES: icd, VK_DRIVER_FILES: icd };
  const browser = await chromium.launch({ channel: "chromium", env, args: [
    "--enable-unsafe-webgpu", "--enable-features=Vulkan,VulkanFromANGLE", "--use-angle=vulkan",
    "--disable-vulkan-surface", "--ignore-gpu-blocklist"] });
  const [width, height] = s.size || [1600, 900];
  const page = await (await browser.newContext({ viewport: { width, height } })).newPage();
  page.on("console", (m) => lines.push(m.text()));
  page.on("pageerror", (e) => lines.push("PAGEERROR " + (e.stack || e.message)));
  page.on("crash", () => lines.push("PAGE CRASHED"));
  await page.addInitScript(({ limits, hide }) => {
    if (!globalThis.GPUAdapter) return;
    const proto = GPUAdapter.prototype;
    const L = Object.getOwnPropertyDescriptor(proto, "limits").get;
    const F = Object.getOwnPropertyDescriptor(proto, "features").get;
    Object.defineProperty(proto, "limits", { get() {
      const real = L.call(this);
      return new Proxy(real, { get(t, k) {
        const v = Reflect.get(t, k);
        return k in limits && typeof v === "number" ? Math.min(v, limits[k]) : v;
      } });
    } });
    Object.defineProperty(proto, "features", { get() {
      return new Set([...F.call(this)].filter((f) => !hide.includes(f)));
    } });
  }, s);

  let booted = false, version = "none", error = "";
  try {
    await page.goto("http://localhost:4180/", { waitUntil: "load" });
    lines.push("ADAPTER " + await page.evaluate(async () => {
      const a = await navigator.gpu?.requestAdapter();
      if (!a) return "none";
      const L = a.limits;
      return JSON.stringify({ vendor: a.info.vendor, arch: a.info.architecture, tex2d: L.maxTextureDimension2D,
        invocations: L.maxComputeInvocationsPerWorkgroup, ssbo: L.maxStorageBuffersPerShaderStage, features: [...a.features] });
    }));
    console.log(name, lines.at(-1));
    const ack = page.locator("#gpu-ack");
    await ack.waitFor({ state: "visible", timeout: 30000 }).then(() => ack.check()).catch(() => {});
    await page.locator("#start-btn:not([disabled])").click({ timeout: 600000 });
    for (let i = 0; i < 600; i++) {
      if (await page.evaluate(() => window.__BGUI__?.window)) { booted = true; break; }
      if (lines.some((l) => /Blender quit|PAGE CRASHED|program exited/.test(l))) break;
      await sleep(1000);
    }
    if (booted) {
      // Use it: dismiss the splash, move the default cube, orbit, render.
      await sleep(15000);
      await page.keyboard.press("Escape"); await sleep(3000);
      await page.screenshot({ path: join(outDir, `${name}-1-boot.png`) });
      await page.mouse.move(width * 0.4, height * 0.45);
      await page.keyboard.press("g"); await page.keyboard.type("x2"); await page.keyboard.press("Enter"); await sleep(3000);
      await page.mouse.down({ button: "middle" }); await page.mouse.move(width * 0.5, height * 0.55, { steps: 10 });
      await page.mouse.up({ button: "middle" }); await sleep(5000);
      await page.screenshot({ path: join(outDir, `${name}-2-edit.png`) });
      lines.push("MARK F12");
      await page.keyboard.press("F12"); await sleep(90000);
      await page.screenshot({ path: join(outDir, `${name}-3-render.png`) });
    }
  } catch (e) { error = String(e.message).split("\n")[0]; }
  await page.screenshot({ path: join(outDir, `${name}-final.png`) }).catch(() => {});
  await browser.close();

  const text = lines.join("\n");
  version = text.match(/wink ready \(GL core (\d\.\d)/)?.[1] ?? "none";
  const quit = /Blender quit|PAGE CRASHED|program exited/.test(text);
  const glsl = text.includes("GLSL 4.30 is not supported");
  const gpuErrors = lines.filter((l) => l.includes("wink: WebGPU error")).length;
  const ok = booted && !quit && !glsl && Number(version) >= 4.3;
  if (!ok && s.required) failed = true;
  summary.push({ scenario: name, ok, required: s.required, gl: version, booted, quit, glslError: glsl, gpuErrors, error });
  await writeFile(join(outDir, `${name}.log`), text);
  console.log(JSON.stringify(summary.at(-1)));
}
await writeFile(join(outDir, "summary.json"), JSON.stringify(summary, null, 2));
server.close();
process.exit(failed ? 1 : 0);
