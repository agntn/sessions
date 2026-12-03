import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DefaultResourceLoader,
  ExtensionRunner,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  type ExtensionFactory,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { onTestFinished } from "vite-plus/test";

/** What a test needs from a Pi session that loaded the extension. */
export interface PiTestHost {
  /** Tools the extension registered, by name. */
  readonly tools: ReadonlyMap<string, ToolDefinition>;
  /** The context Pi's runner hands `execute`. */
  readonly context: ExtensionToolContext;
  /** The registered tool, or a throw when there is none. */
  tool(name: string): ToolDefinition;
}

/**
 * Loads an extension factory through Pi's own loader and runner, so a new host call needs no fake.
 * A factory, not a path: Pi imports paths through jiti, which skips `vi.mock`.
 *
 * @param factory - The extension's default export.
 * @returns {Promise<PiTestHost>} Its tools and an execution context.
 */
export async function loadPiExtension(factory: ExtensionFactory): Promise<PiTestHost> {
  const root = mkdtempSync(join(tmpdir(), "pi-test-host-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));

  const loader = new DefaultResourceLoader({
    cwd: root,
    agentDir: root,
    extensionFactories: [{ name: "sessions", factory }],
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  const [failure] = loaded.errors;
  if (failure) throw new Error(`Pi could not load ${failure.path}: ${failure.error}`);

  const models = await ModelRuntime.create({
    authPath: join(root, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(root, "models"),
    refreshOnCreate: false,
  });
  const runner = new ExtensionRunner(
    loaded.extensions,
    loaded.runtime,
    root,
    SessionManager.inMemory(root),
    new ModelRegistry(models),
  );
  const tools = new Map(
    loaded.extensions.flatMap((extension) =>
      [...extension.tools].map(([name, registered]) => [name, registered.definition] as const),
    ),
  );

  return {
    tools,
    context: runner.createToolContext("call-1", undefined),
    tool(name) {
      const definition = tools.get(name);
      if (!definition) throw new Error(`The extension did not register ${name}`);
      return definition;
    },
  };
}
