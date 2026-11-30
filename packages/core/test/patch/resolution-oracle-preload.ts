import { plugin } from "bun";
import { afterAll } from "bun:test";
import { recordDense, recordSparse } from "./resolution-oracle-cases";

// Instrument the subprocess's compiler inputs only. The production resolvers have no test hooks.
// Anchor on the entry bodies, fail closed if a signature moves, and leave sparse planning's
// projected dense bundles and the variant reader's virtual manifests out of the corpus.
plugin({
  name: "harvest Core resolution inputs",
  setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]patch[\\/](resolve|sparse)\.ts$/ }, async ({ path }) => {
      const source = await Bun.file(path).text();
      const dense = path.endsWith("resolve.ts");
      const anchor = dense
        ? "  const ordered = orderRevisions(bundle, roots, selection);"
        : "    return await resolve(terminal, store, options, overrides, project);";
      if (source.split(anchor).length !== 2) throw new Error("Missing unique resolution entry in " + path);
      const record = dense
        ? "if (!hooks) recordDense(bundle, { availablePlaygrounds, selection, roots });"
        : "if (!overrides?.size && !options.inspectContributions) recordSparse(terminal, store, options);";
      const imports =
        "import { " +
        (dense ? recordDense.name : recordSparse.name) +
        ' } from "../../test/patch/resolution-oracle-cases";\n';
      return { contents: imports + source.replace(anchor, "  " + record + "\n" + anchor), loader: "ts" };
    });
  },
});

// Load the oracle and the Patch modules after registering the loader.
const { checkResolutionCorpus } = await import("./resolution-oracle");
const { checkOverlayCorpus } = await import("./overlay-oracle");
// Both corpus replays can outlast Bun's default hook timeout on a busy host.
afterAll(checkResolutionCorpus, 30_000);
afterAll(checkOverlayCorpus, 30_000);
