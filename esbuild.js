const esbuild = require("esbuild");

const args = process.argv.slice(2);
const isWatch = args.includes("--watch");

async function run() {
  const options = {
    entryPoints: ["./src/extension.ts"],
    bundle: true,
    outfile: "./dist/extension.js",
    external: ["vscode"],
    format: "cjs",
    platform: "node",
    minify: !isWatch,
    sourcemap: true,
  };

  if (isWatch) {
    const ctx = await esbuild.context(options);
    await ctx.watch();
    console.log("watching...");
  } else {
    await esbuild.build(options);
    console.log("build succeeded");
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
