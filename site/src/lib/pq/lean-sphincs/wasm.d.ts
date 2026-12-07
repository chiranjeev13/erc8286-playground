// Vite serves an imported asset's URL under `?url`.
declare module "*.wasm?url" {
  const url: string;
  export default url;
}
