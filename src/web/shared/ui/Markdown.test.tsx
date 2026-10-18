import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { InlineMarkdown, Markdown } from "./Markdown.js";

describe("Markdown", () => {
  it("renders the Lead's tables as tables, not as one line of pipes", () => {
    render(<Markdown>{"| Node | CPU |\n|---|---:|\n| prl-nodes-3qsfje | 25% |"}</Markdown>);
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Node" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "25%" })).toBeInTheDocument();
  });

  it("makes a bold line above its text a section heading, so a report's sections stand apart", () => {
    render(<Markdown>{"**Nodes (4 nodes, all up)**\nFour nodes, 2 vCPU each.\n\n**Findings**"}</Markdown>);
    expect(screen.getByRole("heading", { level: 3, name: "Nodes (4 nodes, all up)" })).toBeInTheDocument();
    expect(screen.getByText("Four nodes, 2 vCPU each.").tagName).toBe("P");
    expect(screen.getByRole("heading", { level: 3, name: "Findings" })).toBeInTheDocument();
  });

  it("keeps bold words inside a sentence as bold text", () => {
    render(
      <Markdown>
        {"**CPU:** very low, under 0.03 cores per app.\n\n- **Memory leak:** none visible"}
      </Markdown>,
    );
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.getByText("CPU:").tagName).toBe("STRONG");
    expect(screen.getByText("Memory leak:").tagName).toBe("STRONG");
  });

  it("still never renders raw HTML from the text", () => {
    const { container } = render(<Markdown>{'<img src="x" onerror="alert(1)"> **bold**'}</Markdown>);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("bold").tagName).toBe("STRONG");
  });
});

describe("InlineMarkdown", () => {
  it("renders an RCA line's bold and code instead of showing the asterisks and backticks", () => {
    const { container } = render(
      <ul>
        <li>
          <InlineMarkdown>{"**Root cause:** `quote.js` sends `quantity`"}</InlineMarkdown>
        </li>
      </ul>,
    );
    expect(screen.getByText("Root cause:").tagName).toBe("STRONG");
    expect(screen.getByText("quote.js").tagName).toBe("CODE");
    expect(container.textContent).not.toContain("**");
    // Inline: no paragraph inside the list item.
    expect(container.querySelector("li p")).toBeNull();
  });
});
