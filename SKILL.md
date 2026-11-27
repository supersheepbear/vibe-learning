---
name: vibe-learning
description: 打开 Vibe Learning：一个在本机网页里学东西的小程序，问一句，AI 边讲边画一张图讲给你听。用户说「/vibe-learning」「打开 Vibe Learning」「打开学习页」「我想学 X」「用 Vibe Learning 学 X」「Vibe Learning 怎么用」「更新 Vibe Learning」「让 Vibe Learning 能读我电脑上的文件」「Vibe Learning 打不开 / 报错」「卸载 Vibe Learning」时使用。
---

# Vibe Learning

这个 skill 所在的文件夹（上面写的 Base directory，一般是 `~/.claude/skills/vibe-learning`）就是整个程序。学是在浏览器的网页里学，本机 CLI 只负责打开、更新、修问题。跟用户说话用中文、用大白话，不讲技术细节，除非他问。

下面的命令里，`$VL` 指这个文件夹。

## 打开

- **macOS**：`open -a "Vibe Learning"`。找不到这个应用，运行 `node "$VL/setup.mjs"` 重新做图标、打开首页（没有 `node` 命令，就用 `~/.vibe-learning/_node/bin/node`）。
- **Linux / 无图形界面的主机**：运行 `node "$VL/serve.mjs"`（如果只启动服务不弹浏览器，加 `--no-open`）。服务会在后台开起来（默认 `http://127.0.0.1:4178`）。

打开以后，用一两句话告诉他首页的访问地址（本机是 `http://127.0.0.1:4178/`；如果通过内网或 Tailscale 访问，告诉他对应的网址）。他是第一次用、或者问怎么用，照下面「怎么用」讲给他。

## 我想学 X

先照「打开」把服务开起来，等 `curl -s --noproxy '*' http://127.0.0.1:4178/__vl` 有回应，再替他开一个项目（`<他的原话>` 照原样放进 JSON）：

```
curl -s --noproxy '*' -X POST -H 'Content-Type: application/json' -H 'Origin: http://127.0.0.1:4178' -d '{"q":"<他的原话>"}' http://127.0.0.1:4178/api/new
```

拿到 `slug` 后：
- **macOS**：运行 `open "http://127.0.0.1:4178/<slug>/?ask=<他的原话，URL 编码>"`
- **Linux**：有桌面就运行 `xdg-open "http://127.0.0.1:4178/<slug>/?ask=<他的原话，URL 编码>"`；没有桌面或通过远程浏览器看，直接把这条链接发给他点开。

页面会自己开始回答这句话，告诉他回答在浏览器里。

## 怎么用（讲给他听）

- 在首页写一句想学的东西，按回车。AI 一边讲一边画图；有先后的事，图会分几页，点「下一步」往下翻。
- 页面右上角有个当前 AI 后端的胶囊按钮，点开可以在 `Claude Code`、`Antigravity` 和 `Codex` 之间切换，也可以调模型和思考力度。
- 哪一段没看懂，用鼠标选中它，点「追问」，问答会挂在旁边；还能在旁边接着追问，或者点开成一整页。
- 想看看自己懂没懂：鼠标移到回答上，点右上角的复述图标，用自己的话讲一遍，AI 会把他讲的画出来、帮他改对。改好的图能收进首页的「思维模型」。
- 用的是他自己本机命令行工具（`claude`、`agy` 或 `codex`）的登录和额度。学习记录只存在这台电脑的 `~/.vibe-learning/` 里。

## 更新

- **macOS**：`bash "$VL/install.sh"`
- **Linux**：拉取最新代码后运行 `node "$VL/serve.mjs" stop && node "$VL/serve.mjs" --no-open`，学习记录不动。

## 让它能读电脑上的文件

页面上的 AI 默认只读得到每个学习项目自己的文件夹。他想让它讲自己电脑上的代码、软件、设置时，先用一句话说清：打开以后它能读这台电脑上的所有文件；它也会上网查资料，网页里万一藏着骗 AI 的话，可能被骗去读私人文件。他同意了，在 `~/.vibe-learning/settings.json` 里写 `"readAnywhere": true`（文件已经有别的内容就只加这一项，不要删掉里面记着的 `backend` 等设置），下一次提问起生效。想关掉，把这一项改成 `false` 或删掉。

## 远程浏览器访问（Tailscale）

如果服务跑在 Linux 主机上、学习者想在另一台电脑通过 Tailscale 打开：
- 启动服务时设 `VIBE_LEARNING_HOST=0.0.0.0`（或主机自己的 Tailscale IP）
- 把允许访问的域名或 IP 放进 `VIBE_LEARNING_ALLOWED_HOSTS`（逗号分隔，比如 `mybox.ts.net,100.64.0.1`）

只有列在白名单里的 `Host` 和 `Origin` 能访问，避免别的网页跨站调用本机服务。

## 出问题

- **点图标没反应、首页打不开**：运行 `node "$VL/serve.mjs" --no-open` 看它说什么；日志在 `~/.vibe-learning/server.log`。端口被占了，告诉他是哪个程序占的。
- **页面上说「找不到 claude / agy / codex 命令」**：确认对应工具已经装好并在 `PATH` 里（或者在右上角切到别的已装后端）。
- **页面上说「没有登录」**：让他在终端运行对应的登录命令（`claude`、`agy` / `aswap` 或 `codex`），照提示登录。
- **页面上说「连不上 …」**：先看终端里的对应命令行工具能不能用。需要代理的话确认服务进程环境里有代理设置；改过环境变量要重启一次服务（`node "$VL/serve.mjs" stop`，再重新启动）。
- **用量到上限**：等额度恢复再问，或者在右上角切换到另外两家后端之一。

## 卸载

先 `node "$VL/serve.mjs" stop`，再删掉快捷方式（macOS 上是 `Vibe Learning.app`）和 `$VL` 这个文件夹。学习记录在 `~/.vibe-learning/`，要不要删问他。

## 改它

想改页面、回答的样子，或者调整后端集成，在 `$VL` 里开一个会话，先读 `AGENTS.md`。
