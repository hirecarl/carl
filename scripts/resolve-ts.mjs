// Lets Node run Carl's TypeScript sources, which import each other with ".js" names.
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    const source =
      specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL?.endsWith(".ts");
    return nextResolve(source ? `${specifier.slice(0, -3)}.ts` : specifier, context);
  },
});
