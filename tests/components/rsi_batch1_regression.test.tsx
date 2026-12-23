import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { normalizeSettingsSection } from "@/lib/navigation";
import { ImportExportSection } from "@/components/settings/ImportExportSection";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? key,
  }),
}));

describe("Super RSI Batch 1 regressions", () => {
  it("F-027: normalizeSettingsSection preserves 'devices'", () => {
    expect(normalizeSettingsSection("devices")).toBe("devices");
    expect(normalizeSettingsSection("network")).toBe("network");
    expect(normalizeSettingsSection("unknown-tab")).toBe("general");
  });

  it("F-019: ImportExportSection requires confirmation before importing SQL backup", () => {
    const onImport = vi.fn().mockResolvedValue(undefined);
    render(
      <ImportExportSection
        status="idle"
        selectedFile="/tmp/backup.sql"
        errorMessage={null}
        backupId={null}
        isImporting={false}
        onSelectFile={vi.fn().mockResolvedValue(undefined)}
        onImport={onImport}
        onExport={vi.fn().mockResolvedValue(undefined)}
        onClear={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /settings\.import/ }));
    expect(onImport).not.toHaveBeenCalled();
    expect(screen.getByText("确认导入配置？")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "settings.import" }));
    expect(onImport).toHaveBeenCalledTimes(1);
  });

  it("F-019: ImportExportSection disables export button while exporting", () => {
    render(
      <ImportExportSection
        status="idle"
        selectedFile=""
        errorMessage={null}
        backupId={null}
        isImporting={false}
        isExporting={true}
        onSelectFile={vi.fn().mockResolvedValue(undefined)}
        onImport={vi.fn().mockResolvedValue(undefined)}
        onExport={vi.fn().mockResolvedValue(undefined)}
        onClear={vi.fn()}
      />,
    );

    const exportBtn = screen.getByRole("button", { name: /导出中/ });
    expect(exportBtn).toBeDisabled();
  });
});
