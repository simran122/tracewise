import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterAll, afterEach, beforeAll } from "vitest";
import { server } from "./msw.js";

// jsdom has no layout: give elements a size so virtualised lists render rows, and stub what it lacks.
const noop = (): void => undefined;

class NoopResizeObserver {
  observe = noop;
  unobserve = noop;
  disconnect = noop;
}
globalThis.ResizeObserver = NoopResizeObserver;

Object.defineProperties(HTMLElement.prototype, {
  offsetHeight: { configurable: true, get: () => 600 },
  offsetWidth: { configurable: true, get: () => 400 },
  clientHeight: { configurable: true, get: () => 600 },
  scrollHeight: { configurable: true, get: () => 600 },
});
Element.prototype.getBoundingClientRect = function getBoundingClientRect(): DOMRect {
  return DOMRect.fromRect({ x: 0, y: 0, width: 400, height: 600 });
};
Element.prototype.scrollTo = noop;
window.scrollTo = noop; // the router restores scroll on navigation; jsdom has no layout

// jsdom has no modal dialogs (the DOM typings say they always exist, hence the optional view of the prototype).
const dialogProto: Partial<Pick<HTMLDialogElement, "showModal" | "close">> = HTMLDialogElement.prototype;
if (!dialogProto.showModal) {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void {
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  };
}

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});
afterEach(() => {
  cleanup();
  server.resetHandlers();
});
afterAll(() => {
  server.close();
});
