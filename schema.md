# 文件格式

数据目录：`~/.vibe-learning/`（环境变量 `VIBE_LEARNING_HOME` 可以换）。

| 文件 | 谁写 | 内容 |
|---|---|---|
| `profile.json` | 学习者（可选） | `{"learner": "学习者是谁、喜欢怎么学"}`，新开的项目都带上这段；没有就用默认的 |
| `settings.json` | 学习者或网页右上角开关 | AI 后端选择、网页配色主题（`theme`）和读取范围配置，格式见下方「settings.json」一节 |
| `server.log` | 服务 | 日志 |
| `<slug>/topic.json` | 首页开项目时服务写，后台开题再补全 | 项目名、学习者、资料在哪、底稿、起步问题 |
| `<slug>/data/qa/<id>.json` | 页面写 | 一次问答 |
| `<slug>/files/` | 学习者或页面上的 AI 写 | 学习者上传的附件（PDF/Word/Excel 会自动抽出 `.extracted.txt` 纯文本副本），以及学习者让 AI 存下的资料（Markdown） |
| `<slug>/media/`、`<slug>/source/` | 做课程的工具 | 只有课程项目有：笔记里的截图；老师的原话，一块一份 |
| `_course/…` | 做课程的工具 | 只有课程项目有。下划线开头，不算项目 |
| `_deleted/<日期时间>-<slug>/` | 服务 | 首页上删掉的项目，整个挪到这里，首页不再列。挪回数据目录、去掉前面的日期时间就找回来了。下划线开头，不算项目 |
| `_deleted/<slug>-备注/qa/<id>.json` | 服务 | 学习页上删掉的备注（连同挂在它下面的备注），每个问答挪到这里。挪回 `<slug>/data/qa/` 就找回来了 |
| `_deleted/<slug>-文件/` | 服务 | 学习页「资料」弹窗里删掉的项目文件，挪到这里。挪回 `<slug>/files/` 就找回来了 |

学习页不再生成 `index.html`：服务每次打开都用 `template.html` 现场生成。以前留下的 `index.html`、`meta.json` 没用了，留着不影响。

学习者的问答和资料，不改不删，除非学习者要求。改数据前先看清每个文件是谁写的，学习者可能刚在页面上问过。

## topic.json

```jsonc
{
  "schema": 2,
  "slug": "mvs1j7ovsvz",             // 小写字母、数字、连字符；和目录名一样
  "title": "VS Code 怎么用",          // 主题名，短
  "scope": "这次想弄懂什么，一句话",
  "learner": "学习者是谁、会什么、为什么学、喜欢怎么学",
  "sources": [                        // 页面上的 AI 需要事实时去读、去查的地方；路径写绝对路径
    { "path": "/Users/me/Projects/my-site", "note": "他自己的代码，主要逻辑在哪个文件" },
    { "url": "https://code.visualstudio.com/docs", "note": "官方文档" }
  ],
  "brief": "底稿：整理好的事实、数字、学习者自己的情况。页面上的 AI 每次都会读到",
  "starters": ["可以从这里问起的问题，2 到 4 个"],
  "createdAt": "2026-10-27T00:00:00.000Z",
  "depth": "standard",                // 可选：讲解深度，simple（浅显）| standard（适中，默认）| deep（深入）；缺省按 standard
  "style": "direct",                  // 可选：讲解风格，direct（直白讲解，默认）| 3b1b | feynman | socratic | textbook | engineering
  "styleNote": "",                    // 可选：补充一句风格说明（不超过 160 字）
  "preparing": true,                  // 只在刚开的项目上：后台还在起标题、写底稿；写好了就去掉
  "intake": {                         // 可选：首页选「先摸底」完成摸底后由服务写入，供开题和首次回答参考
    "at": "2026-10-27T00:00:00.000Z",
    "q": "最初想学的话",
    "rounds": [                       // 1 到 3 轮摸底的题目和学习者作答
      { "questions": [], "answers": { "q1": { "selected": ["a"], "text": "" } } }
    ],
    "summary": "整理后的摸底背景摘要"
  },
  "course": {                         // 只有课程项目有（做课程的工具写，公开版不带这个工具）：一门视频课的一集
    "id": "python",                   // 课的 id：同一门课的几集写一样的，首页按它收成一张卡片，这门课的页在 /_course/<id>/
    "name": "某门课", "no": 1, "total": 9, "teacher": "谁讲的",
    "duration": "2:02:28",            // 视频多长
    "video": "/Users/me/Movies/…/01.mp4"  // 视频文件；页面从 <slug>/video 播放，能拖进度条
  }
}
```

`sources` 里有敏感文件（密钥、密码）时，在 `note` 里写明「只看结构，不写出来」。

## data/qa/<id>.json：一次问答

```jsonc
{
  "id": "q1a17c555744",               // 和文件名一样
  "at": "2026-10-27T00:00:00.000Z",
  "q": "学习者的问题",
  "thread": "mvqp1x2abc",              // 可选：在哪条备注那一页里；没有就是开头那一页
  "anchor": { "qa": "<问答 id>", "start": 30, "end": 38, "text": "选中的那段" },  // 只有一条备注的第一个问答有：从哪个问答的回答里、哪一段长出来
  "retell": { "qa": "<问答 id>" },      // 只有一页复述的第一个问答有：复述的是哪个回答。复述页也用 thread 记一页，但不挂在原文下面
  "lesson": { "part": "learn", "no": 2, "from": 1260, "to": 3900, "raw": "/…/source/块2 ….md" },
                                       // 只有课程项目的笔记有（做课程的工具写）：part 是 pre（预习）、learn（学）、review（复习）；
                                       // 学的那几块还有第几块、视频里从几秒到几秒、这一块老师原话的文件。笔记不算学习者问的问题
  "near": "<笔记的问答 id>",            // 只在课程项目开头那一页上学习者问的问题上：问的时候正在看笔记的哪一块，回答就接在那一块后面
  "color": "red",                      // 可选，只在带 anchor 或 retell 的那个问答上：学习者给这一页（这条备注）标的颜色，red、pink、coral、orange、brown、sand、lime、green、mint、teal、cyan、sky、indigo、violet、purple、magenta、gray、slate 之一
  "blocks": [                          // 回答本身：text、view、saved，格式见 answer-spec.md。课程的笔记里还有 img、fold 和一步一张图的 steps，见下面
    { "t": "text", "md": "……" },
    { "t": "view", "kind": "flow", "…": "…" }
  ],
  "backend": "claude",                 // 可选：这次回答用的是哪家命令行 AI（claude | agy | codex）
  "model": "opus",                     // 可选：这次回答用的模型名称
  "attachments": ["files/a.png"],      // 可选：这次提问附带的当前项目 files/ 下文件相对路径
  "quiz": true,                        // 可选：通过顶栏「考考我」随堂小测提交批改生成的问答
  "interrupted": true,                 // 可选：回答中途断了，存下的是收到的部分
  "marks": [                           // 可选：学习者在这个回答里标黄的地方
    { "start": 12, "end": 40, "text": "标记的原文" }  // 在回答文字（textContent）里的位置；对不上时按原文找
  ],
  "qmarks": [                          // 可选：学习者在自己的问题里标黄的地方，位置算在问题文字 q 里
    { "start": 0, "end": 4, "text": "标记的原文" }
  ]
}
```

`blocks` 里复述页上 AI 画的图（`kind: "draw"`），学习者点了「收进思维模型」，会多一个 `"kept": "<收进来的时间>"`，首页的「思维模型」一栏就列这些图；再点一下取消，字段删掉。

一步步翻的图（`kind: "steps"`，「上一步」「下一步」翻）有两种写法。每一页的话有两种放法：`say` 是已经画在图里的那句话的纯文字，页面上不另显示，只给目录、搜索和后面的回答读（边讲边画）；`md` 是旧写法，显示在图上面。

- 页面上的 AI 回答用的：只有一张完整的图，`{"t":"view","kind":"steps","title":"……","alt":"……","steps":[{"say":"第 1 页图里那句话"},{"say":"……"}],"svg":"<svg…>"}`。图里的东西标 `data-step="2"`（第 2 页起出来）或 `data-step="2-3"`（只在第 2 到 3 页），翻到哪页亮到哪；不标的一直在。图里的话包在 `data-say="3"` 里：第 3 页出来，翻过去以后变淡。
- 课程笔记用的（做课程的工具写）：一页一张图，`steps` 里每页带自己的 `svg`：`{"t":"view","kind":"steps","title":"……","alt":"……","steps":[{"svg":"<svg…>","say":"这一页图里那句话"}]}`。前面几页的话变淡，画图时就画好。

课程笔记里另外两种块（只有做课程的工具写，页面上的 AI 不用）：

- `{"t":"img","items":[{"src":"media/文件名.jpg","caption":"说明"}]}`：一排截图，点了看大图。
- `{"t":"fold","kind":"raw"|"quiz","title":"……","md":"……"}`：折起来的一段。raw 是老师原话，quiz 是自测题（标题是题目，点开是答案）。

文字里的时间（`0:41`、`0:41:12`，时:分 或 时:分:秒；`0:21–1:05` 算一个）在课程项目里会变成能点的链接，点了视频跳过去。

一页复述也是 `thread` 相同的一串问答，第一个带 `retell`。它在复述合集下面，不在原文那一页的侧栏里。

一条备注就是 `thread` 相同的一串问答；它挂在 `anchor.qa` 那个问答的回答上，那个问答在哪一页，备注就在哪一页的侧栏里。备注里还能再长备注，一层层下去。

旧版本留下的字段（`topic.json` 的 `root`、`base`；问答里的 `tier`、`focus`、`angles`、`ctx`、`pano`、`extra`；`data/meta/map.json`）页面不再用，留着不影响。问答里的 `extra` 还会接在原回答后面显示。

## settings.json

放在数据根目录（`~/.vibe-learning/settings.json`），所有字段都是可选的，不写就按默认运行；网页右上角的后端切换浮层也会写入这个文件：

```jsonc
{
  "backend": "claude",                // 当前使用的命令行 AI：claude | agy | codex，默认 claude
  "readAnywhere": false,              // 为 true 时允许 AI 读取整台电脑的文件，默认 false
  "theme": "auto",                    // 可选：网页配色主题，auto（跟随系统，默认）| paper（护眼暖纸）| ink（极简黑白）| night（深色护眼）
  "backends": {
    "claude": { "model": "opus", "effort": "high" },
    "agy": {
      "model": "gemini-4-neon-high",
      "effort": "high",
      "useAswap": true,               // Linux 默认 true（找不到 aswap 时自动退回直接运行 agy）
      "account": "",                  // 可选，传给 aswap run 的账号别名
      "allowWrite": false             // 默认 false（只读 plan 模式）；为 true 时学习问答切到 accept-edits
    },
    "codex": {
      "model": "",                    // 空字符串表示沿用 ~/.codex/config.toml 里的默认模型
      "effort": "high",
      "sandbox": "read-only"          // read-only（默认）或 workspace-write
    }
  }
}
```

服务还认这些环境变量（设置后优先于 `settings.json`）：`VIBE_LEARNING_BACKEND`、`VIBE_LEARNING_MODEL`、`VIBE_LEARNING_EFFORT`、`VIBE_LEARNING_AGY_USE_ASWAP`（`0/false` 或 `1/true`）、`VIBE_LEARNING_AGY_ACCOUNT`、`VIBE_LEARNING_CODEX_SANDBOX`、`VIBE_LEARNING_HOST`、`VIBE_LEARNING_ALLOWED_HOSTS`（逗号分隔的允许访问域名或 `host:port`）、`VIBE_LEARNING_NO_OPEN=1`、`VIBE_LEARNING_NOTES_DIR`（覆盖笔记导出目录）。

## notes/ 导出目录

学习页顶栏点「存笔记」导出的文件，默认写在本仓库根目录下的 `notes/` 文件夹（已列入 `.gitignore`，不提交到 git；环境变量 `VIBE_LEARNING_NOTES_DIR` 可改路径）：

- 命名格式：`<YYYY-MM-DD>-<slug>-<短标题>.md` 或 `.html`（重名自动追加 `-2`、`-3`）。
- Markdown 笔记带 YAML frontmatter、`==高亮标黄==` 与备注引用块；当问答里有 SVG 配图（`draw` 或 `steps`）时，清理后的独立 `.svg` 存在 `notes/<同名>.assets/fig-N.svg` 并用相对路径引用。
- 单文件离线 HTML 笔记内联主题样式与清理后的 SVG 图，含 `steps` 翻页脚本，可直接双击离线打开。
