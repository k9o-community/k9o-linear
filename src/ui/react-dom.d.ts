// @types/react-dom is not installed in this repo; this is the only part of react-dom the iframe entry uses.
declare module "react-dom/client" {
  import type { ReactNode } from "react";
  export function createRoot(container: Element): { render(node: ReactNode): void; unmount(): void };
}
