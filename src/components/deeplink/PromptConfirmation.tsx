import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { DeepLinkImportRequest } from "../../lib/api/deeplink";
import { decodeBase64Utf8 } from "../../lib/utils/base64";

export function PromptConfirmation({
  request,
}: {
  request: DeepLinkImportRequest;
}) {
  const { t } = useTranslation();

  const decodedContent = useMemo(() => {
    if (!request.content) return "";
    return decodeBase64Utf8(request.content);
  }, [request.content]);

  return (
    <div className="space-y-4">
      <h3 className="m-0 text-section text-fg-1">
        {t("deeplink.prompt.title")}
      </h3>

      <div>
        <label className="block text-sm font-medium text-fg-2">
          {t("deeplink.prompt.app")}
        </label>
        <div className="mt-1 text-sm capitalize">{request.app}</div>
      </div>

      <div>
        <label className="block text-sm font-medium text-fg-2">
          {t("deeplink.prompt.name")}
        </label>
        <div className="mt-1 text-sm">{request.name}</div>
      </div>

      {request.description && (
        <div>
          <label className="block text-sm font-medium text-fg-2">
            {t("deeplink.prompt.description")}
          </label>
          <div className="mt-1 text-sm">{request.description}</div>
        </div>
      )}

      <div>
        <div className="flex items-center justify-between gap-2">
          <label className="block text-sm font-medium text-fg-2">
            {t("deeplink.prompt.contentPreview")}
          </label>
          <span className="text-xs text-fg-3 tabular-nums">
            {decodedContent.length}
          </span>
        </div>
        {/* 不得截断提示词正文：隐藏指令可能放在 500 字符之后，而后端会完整落库并可立即启用 */}
        <pre className="mt-1 max-h-48 overflow-auto bg-subtle p-2 rounded text-xs whitespace-pre-wrap break-words border">
          {decodedContent}
        </pre>
      </div>

      {request.enabled && (
        <div className="text-warning-text text-sm flex items-center gap-2">
          <span>⚠️</span>
          <span>{t("deeplink.prompt.enabledWarning")}</span>
        </div>
      )}
    </div>
  );
}
