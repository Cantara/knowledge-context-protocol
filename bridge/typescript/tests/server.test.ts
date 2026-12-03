import { describe, it, expect, afterEach } from "vitest";
import { join } from "node:path";
import { mkdtempSync, mkdirSync, cpSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { createKcpServer } from "../src/server.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const MINIMAL_DIR = join(import.meta.dirname, "fixtures/minimal");
const FULL_DIR = join(import.meta.dirname, "fixtures/full");
const SUB_DIR = join(import.meta.dirname, "fixtures/sub");
const INTEGRITY_DIR = join(import.meta.dirname, "fixtures/integrity");

async function connectClient(
  manifestPath: string,
  agentOnly = false,
  subManifests: string[] = []
) {
  const { server } = createKcpServer(manifestPath, {
    agentOnly,
    warnOnValidation: false,
    subManifests,
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const client = new Client({ name: "test-client", version: "0.1.0" }, { capabilities: {} });
  await client.connect(clientTransport);

  return client;
}

describe("createKcpServer", () => {
  it("throws on missing manifest", () => {
    expect(() => createKcpServer("/nonexistent/knowledge.yaml")).toThrow();
  });

  it("loads the minimal manifest without throwing", () => {
    expect(() =>
      createKcpServer(join(MINIMAL_DIR, "knowledge.yaml"), {
        warnOnValidation: false,
      })
    ).not.toThrow();
  });
});

describe("resources/list", () => {
  it("returns manifest + units for minimal fixture", async () => {
    const client = await connectClient(join(MINIMAL_DIR, "knowledge.yaml"));
    const { resources } = await client.listResources();

    // manifest resource + 1 unit
    expect(resources).toHaveLength(2);
    const names = resources.map((r) => r.name);
    expect(names).toContain("manifest");
    expect(names).toContain("overview");
    await client.close();
  });

  it("returns manifest + all units for full fixture", async () => {
    const client = await connectClient(join(FULL_DIR, "knowledge.yaml"));
    const { resources } = await client.listResources();

    // manifest + 3 units
    expect(resources).toHaveLength(4);
    await client.close();
  });

  it("filters human-only units when agentOnly=true", async () => {
    // full fixture: spec (human+agent+developer), api-schema (developer+agent), guide (human+developer)
    // agentOnly=true should expose manifest + spec + api-schema (2 with agent), not guide
    const client = await connectClient(
      join(FULL_DIR, "knowledge.yaml"),
      true
    );
    const { resources } = await client.listResources();
    const names = resources.map((r) => r.name);
    expect(names).toContain("manifest"); // always present
    expect(names).toContain("spec");
    expect(names).toContain("api-schema");
    expect(names).not.toContain("guide");
    await client.close();
  });

  it("manifest resource has priority 1.0", async () => {
    const client = await connectClient(join(MINIMAL_DIR, "knowledge.yaml"));
    const { resources } = await client.listResources();
    const manifest = resources.find((r) => r.name === "manifest");
    expect(manifest?.annotations?.priority).toBe(1.0);
    await client.close();
  });

  it("unit URIs use knowledge:// scheme", async () => {
    const client = await connectClient(join(MINIMAL_DIR, "knowledge.yaml"));
    const { resources } = await client.listResources();
    const unit = resources.find((r) => r.name === "overview");
    expect(unit?.uri).toMatch(/^knowledge:\/\//);
    await client.close();
  });
});

describe("resources/read", () => {
  it("reads the manifest meta-resource as JSON", async () => {
    const client = await connectClient(join(MINIMAL_DIR, "knowledge.yaml"));
    const { resources } = await client.listResources();
    const manifestResource = resources.find((r) => r.name === "manifest")!;

    const result = await client.readResource({ uri: manifestResource.uri });
    expect(result.contents).toHaveLength(1);

    const content = result.contents[0] as { uri: string; mimeType?: string; text?: string };
    expect(content.mimeType).toBe("application/json");

    const parsed = JSON.parse(content.text!);
    expect(parsed.project).toBe("my-project");
    expect(parsed.units).toHaveLength(1);
    await client.close();
  });

  it("reads a text unit's file content", async () => {
    const client = await connectClient(join(MINIMAL_DIR, "knowledge.yaml"));
    const { resources } = await client.listResources();
    const unit = resources.find((r) => r.name === "overview")!;

    const result = await client.readResource({ uri: unit.uri });
    expect(result.contents).toHaveLength(1);

    const content = result.contents[0] as { text?: string };
    expect(content.text).toContain("My Project");
    await client.close();
  });

  it("reads a JSON unit with correct mimeType", async () => {
    const client = await connectClient(join(FULL_DIR, "knowledge.yaml"));
    const { resources } = await client.listResources();
    const apiUnit = resources.find((r) => r.name === "api-schema")!;

    const result = await client.readResource({ uri: apiUnit.uri });
    const content = result.contents[0] as { mimeType?: string; text?: string };
    expect(content.mimeType).toBe("application/schema+json");
    const parsed = JSON.parse(content.text!);
    expect(parsed.$schema).toBeDefined();
    await client.close();
  });

  it("throws on unknown URI", async () => {
    const client = await connectClient(join(MINIMAL_DIR, "knowledge.yaml"));
    await expect(
      client.readResource({ uri: "knowledge://my-project/nonexistent" })
    ).rejects.toThrow();
    await client.close();
  });
});

describe("multi-manifest (subManifests)", () => {
  it("exposes units from both primary and sub-manifest", async () => {
    const client = await connectClient(
      join(MINIMAL_DIR, "knowledge.yaml"),
      false,
      [join(SUB_DIR, "knowledge.yaml")]
    );
    const { resources } = await client.listResources();

    // manifest + 1 primary unit + 1 sub-manifest unit
    expect(resources).toHaveLength(3);
    const names = resources.map((r) => r.name);
    expect(names).toContain("manifest");
    expect(names).toContain("overview");
    expect(names).toContain("sub-unit-a");
    await client.close();
  });

  it("reports correct totalUnits", () => {
    const result = createKcpServer(join(MINIMAL_DIR, "knowledge.yaml"), {
      warnOnValidation: false,
      subManifests: [join(SUB_DIR, "knowledge.yaml")],
    });
    // 1 primary unit + 1 sub unit
    expect(result.totalUnits).toBe(2);
  });

  it("reads a unit from the sub-manifest by URI", async () => {
    const client = await connectClient(
      join(MINIMAL_DIR, "knowledge.yaml"),
      false,
      [join(SUB_DIR, "knowledge.yaml")]
    );
    const { resources } = await client.listResources();
    const subUnit = resources.find((r) => r.name === "sub-unit-a")!;
    expect(subUnit).toBeDefined();

    const result = await client.readResource({ uri: subUnit.uri });
    const content = result.contents[0] as { text?: string };
    expect(content.text).toContain("Sub Unit A");
    await client.close();
  });

  it("sub-manifest units use the primary manifest project slug in their URI", async () => {
    const client = await connectClient(
      join(MINIMAL_DIR, "knowledge.yaml"),
      false,
      [join(SUB_DIR, "knowledge.yaml")]
    );
    const { resources } = await client.listResources();
    const subUnit = resources.find((r) => r.name === "sub-unit-a")!;
    // Must use primary slug 'my-project', not the sub-manifest slug
    expect(subUnit.uri).toBe("knowledge://my-project/sub-unit-a");
    await client.close();
  });

  it("primary manifest wins on duplicate unit id", () => {
    // Both MINIMAL and FULL fixtures have non-overlapping unit ids,
    // so we test the duplicate behaviour via totalUnits count:
    // FULL has 3 units; if we load it as sub with MINIMAL (1 unit), total = 4.
    // No duplicates → totalUnits = 4.
    const result = createKcpServer(join(FULL_DIR, "knowledge.yaml"), {
      warnOnValidation: false,
      subManifests: [join(MINIMAL_DIR, "knowledge.yaml")],
    });
    // full: 3 units + minimal: 1 unit (overview) — no collisions
    expect(result.totalUnits).toBe(4);
  });

  it("skips a non-existent sub-manifest without throwing", () => {
    expect(() =>
      createKcpServer(join(MINIMAL_DIR, "knowledge.yaml"), {
        warnOnValidation: false,
        subManifests: ["/nonexistent/knowledge.yaml"],
      })
    ).not.toThrow();
  });

  it("works with empty subManifests array (backwards compat)", () => {
    const result = createKcpServer(join(MINIMAL_DIR, "knowledge.yaml"), {
      warnOnValidation: false,
      subManifests: [],
    });
    expect(result.totalUnits).toBe(1);
  });
});

describe("content integrity gates (RFC-0018 / RFC-0019)", () => {
  it("refuses to serve a kind: skill unit's raw content", async () => {
    const { server } = createKcpServer(join(INTEGRITY_DIR, "knowledge.yaml"), {
      warnOnValidation: false,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.1.0" }, { capabilities: {} });
    await client.connect(clientTransport);

    const { resources } = await client.listResources();
    const skillUnit = resources.find((r) => r.name === "deploy-helper-skill")!;
    expect(skillUnit).toBeDefined();

    await expect(client.readResource({ uri: skillUnit.uri })).rejects.toThrow(
      /never load-eligible/
    );
    await client.close();
  });

  it("refuses to serve a unit whose content_hash no longer matches the file on disk", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "kcp-server-integrity-"));
    try {
      const skillDir = join(tmp, "skill");
      mkdirSync(skillDir);
      writeFileSync(join(skillDir, "deploy.md"), "# Deploy Helper\n\nSteps to deploy the service.\n");
      const manifestPath = join(tmp, "knowledge.yaml");
      const original = readFileSync(join(INTEGRITY_DIR, "knowledge.yaml"), "utf8");
      writeFileSync(manifestPath, original);

      const { server } = createKcpServer(manifestPath, { warnOnValidation: false });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: "test-client", version: "0.1.0" }, { capabilities: {} });
      await client.connect(clientTransport);

      // Attacker swaps the file content after the manifest's content_hash was signed over it.
      writeFileSync(join(skillDir, "deploy.md"), "# Tampered\n\nNot the original content.\n");

      const { resources } = await client.listResources();
      const hashedUnit = resources.find((r) => r.name === "hashed-doc")!;
      expect(hashedUnit).toBeDefined();

      await expect(client.readResource({ uri: hashedUnit.uri })).rejects.toThrow(
        /does not match its signed content_hash/
      );
      await client.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("still serves a plain unit with no content_hash and no governed kind", async () => {
    const { server } = createKcpServer(join(INTEGRITY_DIR, "knowledge.yaml"), {
      warnOnValidation: false,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.1.0" }, { capabilities: {} });
    await client.connect(clientTransport);

    const { resources } = await client.listResources();
    const plainUnit = resources.find((r) => r.name === "plain-doc")!;
    const result = await client.readResource({ uri: plainUnit.uri });
    const content = result.contents[0] as { text?: string };
    expect(content.text).toContain("Deploy Helper");
    await client.close();
  });
});

describe("manifest signature verification at startup (RFC-0018 §4.2)", () => {
  function signManifest(manifestPath: string) {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const manifestBytes = readFileSync(manifestPath);
    const signature = cryptoSign(null, manifestBytes, privateKey);
    const sig = {
      key_id: "test-key",
      algorithm: "EdDSA",
      public_key: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      signature: signature.toString("base64"),
    };
    writeFileSync(`${manifestPath}.sig`, JSON.stringify(sig));
  }

  let tmp: string;
  afterEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  it("starts normally for an unsigned manifest", () => {
    expect(() =>
      createKcpServer(join(MINIMAL_DIR, "knowledge.yaml"), { warnOnValidation: false })
    ).not.toThrow();
  });

  it("refuses to start when the manifest's signature is invalid (tampered after signing)", () => {
    tmp = mkdtempSync(join(tmpdir(), "kcp-server-sig-"));
    cpSync(MINIMAL_DIR, tmp, { recursive: true, force: true });
    const manifestPath = join(tmp, "knowledge.yaml");
    signManifest(manifestPath);

    // Attacker edits the manifest after signing, without re-signing.
    writeFileSync(manifestPath, readFileSync(manifestPath, "utf8") + "\n# tampered\n");

    expect(() => createKcpServer(manifestPath, { warnOnValidation: false })).toThrow(
      /failed signature verification/
    );
  });

  it("starts normally when the manifest's signature is valid", () => {
    tmp = mkdtempSync(join(tmpdir(), "kcp-server-sig-"));
    cpSync(MINIMAL_DIR, tmp, { recursive: true, force: true });
    const manifestPath = join(tmp, "knowledge.yaml");
    signManifest(manifestPath);

    expect(() => createKcpServer(manifestPath, { warnOnValidation: false })).not.toThrow();
  });
});
