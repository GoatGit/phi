import { describe, expect, it } from "vitest";
import zh from "@/i18n/locales/zh.json";
import zhTW from "@/i18n/locales/zh-TW.json";
import en from "@/i18n/locales/en.json";
import ja from "@/i18n/locales/ja.json";

// 事件的密钥提示是用户拼 webhook 请求的唯一说明书。它曾经写着
// `x-phi-signature`——后端从来没看过这个头，照提示拼出来的请求永远 401。
// 这里把「提示里出现的头名必须是后端真正认的那两个」钉住：
// control.rs 里读的是 `x-hub-signature-256`（GitHub 原生 HMAC）与
// `x-phi-webhook`（手工 curl 用的口令）。
const locales: Array<
  [string, { tasks: { router: { events: { secretHint: string } } } }]
> = [
  ["zh", zh],
  ["zh-TW", zhTW],
  ["en", en],
  ["ja", ja],
];

describe("事件触发的密钥提示", () => {
  it.each(locales)("%s 写的是后端真的会看的请求头", (_name, locale) => {
    const hint = locale.tasks.router.events.secretHint;
    expect(hint).toContain("x-hub-signature-256");
    expect(hint).not.toContain("x-phi-signature");
  });
});
