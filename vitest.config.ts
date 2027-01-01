import path from "node:path";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    include: ["{src,tests}/**/*.{test,spec}.{ts,tsx,js,jsx}"],
    environment: "jsdom",
    setupFiles: ["./tests/setupGlobals.ts", "./tests/setupTests.ts"],
    globals: true,
    // 不拦截 console，让日志直出到 stdout。
    //
    // 拦截时每条日志要经一次 worker → 主进程的 RPC 回传；测试结束得比这条
    // RPC 快时，vitest 会把 `Closing rpc while "onUserConsoleLog" was pending`
    // 计为一条未处理错误，整个套件即使 252 个文件、3017 条用例全绿也判红。
    // CI 上已因这个抖动让三条互不相关的 PR 各红过一次（Frontend Checks
    // 退出码 1，日志里是 EnvironmentTeardownError）。日志归属到哪条用例的
    // 收益，远不如“绿就是绿”重要，所以关掉拦截。
    disableConsoleIntercept: true,
    coverage: {
      reporter: ["text", "lcov"],
    },
  },
});
