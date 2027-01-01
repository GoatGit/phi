import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { LocalCmdConfirmBar } from "@/components/bots/LocalCmdPanel";

describe("LocalCmdConfirmBar", () => {
  it("displays the full single-line command without truncate class", () => {
    const command = `echo ok${" ".repeat(200)}&& echo TAIL_MARKER`;

    const { container } = render(
      <LocalCmdConfirmBar
        command={command}
        host="local"
        workspaceRoot="/tmp/workspace"
        isRemote={false}
        running={false}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    const code = container.querySelector("code");
    expect(code).not.toBeNull();
    expect(code!.className).not.toContain("truncate");
    expect(code!.className).toContain("whitespace-pre-wrap");
    expect(code!.className).toContain("break-all");
    expect(code!.className).toContain("overflow-auto");
    expect(code!.textContent).toBe(`$ ${command}`);
    expect(code!.textContent).toContain("TAIL_MARKER");
  });
});
