import { checkoutAt, discoverCheckouts, type Device } from "../../src/device.js";
import type { RenderScope } from "../../src/render/links.js";

export async function renderScope(device: Device, path = "all"): Promise<RenderScope> {
  return path === "all"
    ? { scope: "all", checkouts: await discoverCheckouts(device) }
    : { scope: "here", checkouts: [await checkoutAt(path)] };
}
