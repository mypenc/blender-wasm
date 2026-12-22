// Which Chromium launch setup gives WebGPU on lavapipe, and with what limits?
import { chromium } from "playwright";
import { readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
const dir = "/usr/share/vulkan/icd.d/";
const icd = dir + readdirSync(dir).find((f) => f.startsWith("lvp_icd"));
const env = { ...process.env, VK_ICD_FILENAMES: icd, VK_DRIVER_FILES: icd };
const base = ["--no-sandbox", "--disable-gpu-sandbox", "--enable-unsafe-webgpu", "--enable-features=Vulkan", "--ignore-gpu-blocklist"];
const sets = {
  headless_nosandbox: [true, [...base, "--use-angle=vulkan", "--disable-vulkan-surface"]],
  headed_angle_vulkan: [false, [...base, "--use-angle=vulkan", "--use-gl=angle"]],
  headed_plain: [false, base],
  headed_webgpu_compat: [false, [...base, "--use-webgpu-adapter=default", "--enable-dawn-features=allow_unsafe_apis", "--disable-software-rasterizer"]],
};
const server = createServer((q, r) => r.end("<p>probe")).listen(4190);
const out = [];
for (const [name, [headless, args]] of Object.entries(sets)) {
  let result;
  try {
    const b = await chromium.launch({ channel: "chromium", headless, env, args });
    const p = await b.newPage();
    await p.goto("http://localhost:4190/");
    result = await p.evaluate(async () => {
      const a = await navigator.gpu?.requestAdapter();
      if (!a) return "no adapter";
      const L = a.limits;
      return { arch: a.info.architecture, desc: a.info.description, tex2d: L.maxTextureDimension2D,
        invocations: L.maxComputeInvocationsPerWorkgroup, ssbo: L.maxStorageBuffersPerShaderStage,
        dualsrc: a.features.has("dual-source-blending"), f32filter: a.features.has("float32-filterable") };
    });
    await b.close();
  } catch (e) { result = String(e.message).split("\n")[0]; }
  out.push({ name, result });
  console.log(name, JSON.stringify(result));
}
writeFileSync("probe.json", JSON.stringify(out, null, 1));
server.close();
