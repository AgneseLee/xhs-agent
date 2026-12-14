# 小红书 Android CLI

需要 Node.js 24+、`agent-device`、ADB，以及已登录小红书的 Android 手机。手机需授权 USB 调试，并让小红书界面可交互。默认连接已验证的设备序列号 `5811d7f7`。可以通过 `XHS_SERIAL`、`XHS_AGENT_DEVICE`、`XHS_STATE_DIR` 指定设备、命令和状态目录。

涉及手机的命令会先通过 ADB 检查屏幕状态。手机息屏时，CLI 会先唤醒并确认手机已醒，再打开小红书或读取现有会话的界面。

自动评论使用 GPT-6.1 Sol，需要已登录的 Codex CLI。默认从 PATH 查找 `codex`，也可用 `XHS_CODEX_BIN` 指定可执行文件的绝对路径。macOS 上，生成器会读取系统的 HTTPS 代理，也支持通过 `HTTPS_PROXY` 显式指定。

```sh
node cli.mjs search 兔子 鸭子 --min-likes 101 --limit 5
node cli.mjs search --home --limit 10
node cli.mjs like ID1 ID2 ID3
node cli.mjs comment <id>
node cli.mjs comment <id> --text '礼物全退，兔总只接受书面道歉'
node cli.mjs publish
node cli.mjs status
npm test
```

`search` 返回可传给 `like` 和 `comment` 的 ID。ID 由帖子标题和作者生成。推荐流变化后可能要重新搜索。两个互动命令会执行操作。手动和定时的自动评论都把标题和可读正文交给 `codex exec`，实时写一句有梗的短评。CLI 核对评论引用的正文片段和当天的重复记录。内容不足、求助类、生成超时或输出校验失败时会跳过。评论须为一行且少于 20 字，含标点和表情。使用 `--text` 时直接校验并发送指定评论。`publish` 只预览当前最老的草稿，`publish --apply` 发布并占用当日的发布名额。

多个搜索词会逐个搜索，`--limit` 按词计算。JSON 结果中的 `source` 标明关键词，进度和每个词的结果数写入标准错误。
搜索后保留手机上的结果页。紧接着运行同一结果页的 `comment` 或 `like` 时，CLI 直接在这页找帖子。

手动和定时点赞都先进入帖子详情，停留至少 15 秒，再重新核对帖子和点赞按钮。确认仍是同一帖子且尚未点赞时才点击。批量点赞在两篇之间返回列表，处理完后到「我 → 赞过」下拉刷新，用标题和作者核对目标帖子。输出的 `confirmed` 是个人主页上已核对的条数，之前已点赞的帖子会标为 `already-liked`。未核实的点击保留为 `pending`，不会再次点击。

## 编辑定时任务

编辑项目根目录的 [config.json](config.json)。`schedule` 是任务列表，每项都有唯一的数字 `id`、说明 `desc` 和任务类型 `type`（`search`、`home`、`publish` 或 `reply`）。前三种任务使用北京时间 `starttime`（`HH:MM`），回复任务使用 `intervalMinutes`。

例如，要让搜索任务在 12:00 搜索「兔子」，每篇先点赞再评论，可以把对应字段改成：

```json
{
  "starttime": "12:00",
  "type": "search",
  "desc": "搜索兔子，点赞并评论 10 篇",
  "keyword": "兔子",
  "actions": ["like", "comment"],
  "postCount": 10
}
```

- `search` 使用单个 `keyword` 的搜索结果。需要搜索两个关键词时，各配置一条任务。`home` 使用首页发现流。
- `enabled` 默认 `true`。设为 `false` 可关闭任务，定时、单项和批量执行均跳过该任务。
- `actions` 支持 `["like"]`、`["comment"]`，也可以包含两项。每篇按数组顺序执行，全部动作已确认才计入 `postCount`。选中的帖子先记入 SQLite，续跑时先处理该帖。已在当天互动过的帖子会跳过。
- `minLikes` 默认 100，设为 0 可取消最低点赞数限制。`maxPages` 默认 30。候选不足时按实际完成篇数记录。
- `startWindowMinutes` 默认 10 分钟，`runWindowMinutes` 默认 60 分钟，都从 `starttime` 起算。四项都可省略。互动时间重叠时，按列表顺序选择到期任务。
- 每天可配置一个发布任务。任务发布最老的草稿。错过多天时只处理最近到期的一次。`yieldBeforeSeconds` 指定在发布时间前多少秒暂停互动。

调整已有任务时保留 `id`，当天进度会继续使用。已经选中的帖子继续执行选中时保存的动作。新增任务用新的 `id`，删除条目可停用对应任务。每次 `tick` 都会重新读取配置。可用 `node cli.mjs schedule-plist > /dev/null` 检查配置。

`npm run schedule:check` 的 `progress.posts` 显示完成篇数、处理中篇数和目标篇数，`progress.like` 和 `progress.comment` 分别显示动作计数。定时点赞会核对同一帖子上的点赞状态。结果待确认时，续跑会查「我 → 赞过」后再继续。

填完评论后，CLI 等界面连续稳定 1.8 秒，再读取当前的发送按钮。工具明确返回未点击时，重新等待并定位按钮。点击结果不明时先核验，仍无法确认则保留为 `pending`。

每次核验前，CLI 到「我 → 评论」顶部下拉刷新，同时匹配评论文字和对应笔记后才标为 `done`。发送后若两次刷新仍找不到，或刷新失败，保留为 `pending`。再次执行同一条评论命令只刷新并复查历史。定时和手动互动任务遇到单篇帖子核验异常时会跳到下一篇。该帖不计入完成篇数，已记录的点赞和评论状态仍保留。续跑遇到旧的待确认记录时会先复查，仍无法确认便跳过该帖。

发布结果不明时，保留手机界面并暂停发布。核实该条草稿的结果后运行 `node cli.mjs resolve-publish published` 或 `node cli.mjs resolve-publish not-published`。

「评论回复」任务在手机空闲时按 `intervalMinutes` 检查「消息 → 评论和@」，当前设置为每 20 分钟。可在任务列表修改间隔、启停或立即执行，同一收件箱可配置一项。首次只处理未读，后续逐条处理新消息。复用 Codex 评论生成器现场生成并直接发送，纯笑声或表情可跳过。待确认的回复只复查。

## 本机任务控制台

```sh
npm ci
npm run console
```

在本机打开 [127.0.0.1:3000](http://127.0.0.1:3000)。任务默认按北京时间的开始时间从早到晚排列，开始时间相同的任务按配置顺序排列，按间隔运行的任务排在末尾。切换到「按配置顺序」后，可在任务行的更多操作中上移或下移任务。任务行的更多操作也提供编辑和删除。修改会在下次 `tick` 生效。若保存时提示配置已更新，请取消编辑，在列表的「更多」菜单中选择「重新读取配置」。

页面顶部可查看、启动和停止 macOS 定时服务。启动后会立即检查到期任务，包括草稿发布。控制台每 5 秒读取一次服务状态和任务进度。使用自定义 `XHS_STATE_DIR` 时，以相同设置启动控制台和定时服务。

任务行的「立即执行」会单独运行该任务，即使定时服务未启动，或任务已错过、已过期。未完成的任务会接续已有进度。已完成的任务会开启新一轮并保留历史记录，互动仍会跳过已有操作记录的帖子。再次执行发布任务会尝试发布下一条草稿。若有发布结果待确认，需先核实。

任务行的「启用」开关默认打开。关闭后保留执行历史，下次定时检查将跳过该任务。

列表「更多」菜单里的「运行已启用任务」按确认时的列表顺序逐项执行，结束后可查看每项结果。若批次中的发布结果待确认，剩余任务会跳过，保留手机界面以便核实。

列表「更多」菜单里的「重置全部任务」为北京时间当天开启新一轮，已启用任务恢复为「待执行」，本轮进度归零，执行历史保留。已过开始时间的任务当天可手动执行，未来时段照常运行。当天已发布过草稿时，可手动发布下一条。发布结果待确认时，先核实再重置。

## 启用 macOS 定时任务

从项目目录运行 `npm run schedule:start`。它会生成并校验 plist，再加载服务。加载后会立即检查是否有到期任务，之后默认每 30 秒检查一次。修改 `checkIntervalSeconds` 后，先停止再启动服务。

```sh
npm run schedule:start
npm run schedule:check
npm run schedule:stop
```

`npm run schedule:check` 查看 launchd 服务、每项任务的北京时间、阶段和进度，包含到期、错过窗口及发布待确认的状态。`npm run schedule:stop` 停用服务并保留配置和历史。定时日志在 `.xhs/schedule.log` 和 `.xhs/schedule.err.log`。`node cli.mjs status` 可查看当天的操作明细。
