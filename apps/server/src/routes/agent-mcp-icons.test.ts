import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import type { Icon } from "@modelcontextprotocol/sdk/types.js"
import { describe, expect, it } from "vitest"
import type { Ctx } from "../context.ts"
import { buildMcpServer, serverIcons } from "./agent.ts"

const webPublic = fileURLToPath(new URL("../../../web/public/", import.meta.url))
const largestInlineIconClientsTake = 32 * 1024

async function initialize(icons: Icon[], websiteUrl?: string) {
  const server = buildMcpServer(
    { version: "1.2.3" } as Ctx,
    (_tool, _kind, _args, run) => run(),
    { admin: true, reach: null },
    { icons, websiteUrl },
  )
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "test", version: "1" })
  await server.connect(serverSide)
  await client.connect(clientSide)
  try {
    return client.getServerVersion()
  } finally {
    await client.close()
  }
}

describe("the MCP server's identity", () => {
  it("gives the logo inline in initialize, the PNG first, then the SVG", async () => {
    const info = await initialize(serverIcons(webPublic), "https://ops.example.com")
    expect(info).toMatchObject({ name: "n8n-ops", version: "1.2.3", websiteUrl: "https://ops.example.com" })
    const icons = info?.icons ?? []
    expect(icons.map(({ mimeType, sizes }) => ({ mimeType, sizes }))).toEqual([
      { mimeType: "image/png", sizes: ["128x128"] },
      { mimeType: "image/svg+xml", sizes: ["any"] },
    ])
    const files = ["icon-128.png", "favicon.svg"]
    for (const [i, icon] of icons.entries()) {
      const prefix = `data:${icon.mimeType};base64,`
      expect(icon.src.startsWith(prefix)).toBe(true)
      expect(Buffer.from(icon.src.slice(prefix.length), "base64")).toEqual(
        readFileSync(join(webPublic, files[i] as string)),
      )
      expect(icon.src.length).toBeLessThanOrEqual(largestInlineIconClientsTake)
    }
  })

  it("ships a 128 by 128 PNG and an SVG without script", () => {
    const png = readFileSync(join(webPublic, "icon-128.png"))
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([128, 128])
    const svg = readFileSync(join(webPublic, "favicon.svg"), "utf8")
    expect(svg).not.toMatch(/<script|<foreignObject|\son\w+\s*=|javascript:|href\s*=/i)
  })

  it("leaves the icons out when the web folder has no logo", async () => {
    expect(serverIcons(undefined)).toEqual([])
    expect(serverIcons(join(webPublic, "missing"))).toEqual([])
    expect((await initialize([]))?.icons).toBeUndefined()
  })
})
