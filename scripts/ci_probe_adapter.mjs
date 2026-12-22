// Which Chromium launch setup gives WebGPU on lavapipe, and with what limits?
import { chromium } from "playwright";
import { readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
const dir = "/usr/share/vulkan/icd.d/";
const icd = dir + readdirSync(dir).find((f) => f.startsWith("lvp_icd"));
const env = { ...process.env, VK_ICD_FILENAMES: icd, VK_DRIVER_FILES: icd };
const base = ["--no-sandbox", "--disable-gpu-sandbox", "--enable-unsafe-webgpu", "--enable-features=Vulkan", "--ignore-gpu-blocklist"];
const vk = [...base, "--use-vulkan=native", "--use-angle=vulkan"];
const sets = {
  native_vulkan_headed: [false, vk, "chromium"],
  native_vulkan_nodefaults: [false, vk, "chromium", true],
  native_vulkan_headless: [true, [...vk, "--disable-vulkan-surface"], "chromium", true],
  native_vulkan_inproc: [false, [...vk, "--in-process-gpu", "--enable-features=Vulkan,VulkanFromANGLE,DefaultANGLEVulkan"], "chromium", true],
  google_chrome_stable: [false, vk, "chrome", true],
};
const server = createServer((q, r) => r.end("<p>probe")).listen(4190);
const out = [];
for (const [name, [headless, args, channel, strip]] of Object.entries(sets)) {
  let result;
  try {
    const b = await chromium.launch({ channel, headless, env, args,
      ignoreDefaultArgs: strip ? ["--enable-unsafe-swiftshader", "--use-angle=swiftshader-webgl", "--use-gl=swiftshader"] : [] });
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
