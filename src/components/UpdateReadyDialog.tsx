import { useTranslation } from "react-i18next";
import { ArrowUpCircle, Loader2 } from "@/components/icons/phiIconSet";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/lib/toast";
import { extractErrorMessage } from "@/utils/errorUtils";
import { useUpdate } from "@/contexts/UpdateContext";

/**
 * 后台自动下载完成后的居中弹窗提醒：避免仅靠角落 toast 导致用户错过更新。
 * 点击「稍后提醒」或关闭弹窗会记录该版本已提醒（侧栏红点仍保留）。
 */
export function UpdateReadyDialog() {
  const { t } = useTranslation();
  const {
    isReadyToInstall,
    isDismissed,
    isInstalling,
    updateInfo,
    installUpdate,
    dismissUpdate,
  } = useUpdate();

  const version = updateInfo?.availableVersion;
  const open = Boolean(isReadyToInstall && !isDismissed && version);
  const notes = updateInfo?.notes?.trim();

  const handleInstall = () => {
    void installUpdate().catch((err) => {
      toast.error(
        t("settings.updateFailed", {
          defaultValue: "更新安装失败，请检查网络后重试。",
        }),
        { description: extractErrorMessage(err) || undefined },
      );
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !isInstalling) {
          dismissUpdate();
        }
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ArrowUpCircle className="h-5 w-5 text-action" />
            <span>
              {t("settings.updateReadyDialogTitle", {
                version,
                defaultValue: "新版本 v{{version}} 已准备就绪",
              })}
            </span>
          </DialogTitle>
          <DialogDescription>
            {t("settings.updateReadyDialogDesc", {
              defaultValue: "安装包已在后台下载完成，重启应用即可完成更新。",
            })}
          </DialogDescription>
        </DialogHeader>

        {notes && (
          <div className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-panel border border-border bg-subtle px-3 py-2 text-caption text-fg-2">
            {notes}
          </div>
        )}

        <DialogFooter className="gap-2 sm:gap-2">
          <Button
            type="button"
            variant="neutral"
            disabled={isInstalling}
            onClick={dismissUpdate}
          >
            {t("settings.remindLater", { defaultValue: "稍后提醒" })}
          </Button>
          <Button
            type="button"
            variant="solid"
            disabled={isInstalling}
            onClick={handleInstall}
          >
            {isInstalling && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {t("settings.restartNow", { defaultValue: "立即重启" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
