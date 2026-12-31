const labels = {
  将移除: ["Remove", "將移除", "削除する内容"],
  将保留: ["Keep", "將保留", "残す内容"],
  恢复全文: ["Restore original", "還原全文", "全文を復元"],
  采用精简内容: ["Use shortened draft", "採用精簡內容", "短縮案を使う"],
  预览精简内容: ["Preview shortened draft", "預覽精簡內容", "短縮案を確認"],
  待办: ["To do", "待辦", "未着手"],
  进行中: ["In progress", "進行中", "進行中"],
  待审阅: ["In review", "待審閱", "レビュー待ち"],
  已完成: ["Done", "已完成", "完了"],
  选择工作区: ["Choose workspace", "選擇工作區", "ワークスペースを選択"],
  "加载中…": ["Loading…", "載入中…", "読み込み中…"],
  暂无工作区: ["No workspaces", "尚無工作區", "ワークスペースなし"],
  "金手指：语音或剪贴板闪念建卡": [
    "Create from voice or clipboard",
    "用語音或剪貼簿建立任務",
    "音声またはクリップボードから作成",
  ],
  刷新任务: ["Refresh tasks", "重新整理任務", "タスクを更新"],
  "通知对应的任务已不可用，可能已处理或权限已变化。请重新选择工作区查看。": [
    "This task is no longer available. Select a workspace again to review access.",
    "通知中的任務已無法使用，請重新選擇工作區。",
    "通知のタスクを表示できません。ワークスペースを選び直してください。",
  ],
  手机端金手指闪念成卡: [
    "Quick task capture",
    "手機快速建立任務",
    "クイックタスク",
  ],
  "金手指 · 闪念成卡": ["Quick task", "快速建立任務", "クイックタスク"],
  直派电脑独立工作树: [
    "Run in a separate desktop worktree",
    "派送至電腦獨立工作樹",
    "PC の独立した作業ツリーで実行",
  ],
  闪念任务内容: ["Quick task details", "快速任務內容", "タスクの内容"],
  "说两句话或粘贴报错文字，电脑端自动建卡开跑…": [
    "Dictate or paste an error to run on your desktop…",
    "說出需求或貼上錯誤，在電腦執行…",
    "依頼を話すかエラーを貼り付けて PC で実行…",
  ],
  剪贴板: ["Paste", "貼上", "貼り付け"],
  "转写中…": ["Transcribing…", "轉錄中…", "文字起こし中…"],
  语音: ["Voice", "語音", "音声"],
  "派发中…": ["Sending…", "派送中…", "送信中…"],
  创建并执行: ["Create and run", "建立並執行", "作成して実行"],
  重新加载: ["Retry", "重新載入", "再読み込み"],
  新建任务标题: ["New task title", "新任務標題", "新しいタスク名"],
  "新建任务标题…": ["New task title…", "新任務標題…", "新しいタスク名…"],
  添加: ["Add", "新增", "追加"],
  当前筛选下没有任务: [
    "No matching tasks",
    "沒有符合的任務",
    "該当するタスクなし",
  ],
  本次通知: ["From notification", "來自通知", "通知対象"],
  自动化任务: ["Automations", "自動化任務", "自動化"],
  运行中: ["Running", "執行中", "実行中"],
  已暂停: ["Paused", "已暫停", "一時停止中"],
  暂停: ["Pause", "暫停", "一時停止"],
  启用: ["Enable", "啟用", "有効にする"],
  "加载工作区中…": [
    "Loading workspaces…",
    "正在載入工作區…",
    "ワークスペースを読み込み中…",
  ],
  "暂无工作区，请确认 PC 端 PHI 已启动": [
    "No workspace. Check that PHI is running on your computer.",
    "尚無工作區，請確認電腦已啟動 PHI",
    "PC で PHI が起動しているか確認してください",
  ],
  更新状态: ["Update status", "更新狀態", "状態を変更"],
  剪贴板当前没有可用文本: [
    "No text to paste",
    "剪貼簿沒有文字",
    "貼り付ける文字がありません",
  ],
  "系统未授权直接读取剪贴板，请长按输入框粘贴": [
    "Long press the field to paste manually.",
    "請長按輸入框貼上。",
    "入力欄を長押しして貼り付けてください",
  ],
  "全部 %": ["All %", "全部 %", "すべて %"],
  "修改任务 % 状态": [
    "Change status of %",
    "修改任務 % 狀態",
    "% の状態を変更",
  ],
  "立即运行 %": ["Run % now", "立即執行 %", "% を今すぐ実行"],
  "% 待办": ["% open", "% 待辦", "未完了 %"],
  "超出 % 个字符，请精简后再执行。内容已保留。": [
    "% over the limit. Shorten before running. Your draft is intact.",
    "超出 % 個字元，請精簡後再執行。已保留內容。",
    "% 文字超過。下書きを保持しています。短くして実行してください。",
  ],
  "还可输入 % 个字符": [
    "% characters left",
    "還可輸入 % 個字元",
    "残り % 文字",
  ],
  "已建卡 % 并在电脑端启动工作树": [
    "Created % and started a desktop worktree",
    "已建卡 % 並在電腦啟動工作樹",
    "% を作成し PC の作業ツリーを開始しました",
  ],
  "已建卡 %": ["Created %", "已建立 %", "% を作成しました"],
  定时任务加载失败: [
    "Could not load scheduled tasks",
    "無法載入排程任務",
    "定期タスクの読み込みに失敗",
  ],
  任务加载失败: [
    "Could not load tasks",
    "無法載入任務",
    "タスクの読み込みに失敗",
  ],
  对话: ["Chat", "對話", "チャット"],
  任务: ["Tasks", "任務", "タスク"],
  设备: ["Devices", "裝置", "デバイス"],
} as const;

export function mobileLocale(language: string) {
  if (/^zh-(TW|HK|MO|Hant)/i.test(language)) return "zh-TW";
  if (/^en/i.test(language)) return "en";
  if (/^ja/i.test(language)) return "ja";
  return "zh-CN";
}
export function label(key: keyof typeof labels, value?: string | number) {
  const lang = mobileLocale(document.documentElement.lang);
  const variants = labels[key];
  const text =
    lang === "en"
      ? variants[0]
      : lang === "zh-TW"
        ? variants[1]
        : lang === "ja"
          ? variants[2]
          : key;
  return value === undefined ? text : text.replace("%", () => String(value));
}
