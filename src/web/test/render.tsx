import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type RenderResult, render } from "@testing-library/react";
import axe from "axe-core";
import type { ReactElement } from "react";
import { expect } from "vitest";

export const renderWithQuery = (ui: ReactElement): RenderResult => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
};

/** WCAG checks on the rendered DOM. Colour contrast needs real layout, so it is checked in the browser instead. */
export const expectAccessible = async (container: Element): Promise<void> => {
  const results = await axe.run(container, {
    rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
  });
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(" | ")}`)).toEqual([]);
};

/** The value a Select shows. Its trigger also holds every option label, hidden, to size itself to the longest. */
export const selectedLabel = (combobox: HTMLElement): string =>
  combobox.querySelector(".select-value .ellipsis")?.textContent ?? "";
