# 在 Telegram 使用个人版 Rakazo

一个 Rakazo 助手对应一个 Telegram Bot。打开这个 Bot 的私聊，就能接着在 Web 或桌面端的主会话聊。无需选择会话、创建话题或安装自签名的 iOS 客户端。多助手协作用独立的私人群，每个助手用自己的 Telegram 账号发言。

个人版的入口在 **助手 → 设置 → Telegram**。原有的「设置 → 消息应用」仍可连接其他 Bot。两个入口、不同实例和其他工具不能同时接收同一个 Bot 的消息。

## 接入前

- 从 `personal` 分支构建 API、Worker 和 Web。已发布的上游镜像不包含此功能。已运行的服务器先看下文的[升级与回退](#升级与回退)。
- 用 [BotFather](https://t.me/BotFather) 创建或选择一个专用 Bot。使用可加入群组的 Bot，无需开启话题模式。曾贴进聊天、工单或日志的令牌应先在 BotFather 换新。
- API 需要能访问 `api.telegram.org`。原生消息走 [getUpdates 长轮询](https://core.telegram.org/bots/api#getupdates)，有消息时立即返回。无需开放 webhook、设置公网入站转发或把令牌写进 Compose。已有 webhook 的 Bot 会被拒绝，原 webhook 会保留。
- Mini App 需要手机能访问、证书受信的 HTTPS 站点。将 `WEB_ORIGIN` 指向该站点，按[自部署配置](./self-host-configuration.md)设置 `API_URL` 和 `BETTER_AUTH_URL`。同源代理要能访问 `/telegram`、`/api/auth/`、`/rpc/` 和原客户端需要的资源与实时连接。只配置了 HTTP 时，原生聊天和命令仍可用，操作复杂表单请使用已登录的 Web 或桌面端。

## 首次配对

1. 助手所有者登录 Rakazo，点击助手头像，展开「设置」，选择「Telegram」。输入对应 Bot 的令牌并连接。
2. 用手机扫描桌面配对窗口的二维码，或点「打开 Telegram」，在 Bot 的私聊里点「开始」。回到刚才的设置，核对 Telegram 账号和两边显示的六位确认码。只有一致时才点「配对我的账号」。链接有效期为五分钟，过期可重新获取。
3. 回到私聊。连接成功的卡片会显示助手名。发送一句话，确认 Web 只出现一次。再从 Web 发送，Telegram 里的本人消息会标注「来自你」。
4. 其他助手逐个重复上述步骤，使用同一个 Telegram 账号。默认不会把旧记录批量转发到 Telegram。用 `/history` 查看历史，或点菜单按钮打开原会话。之前有待回答的请求时，欢迎卡会显示待处理数量。

只收到 `/start` 或只有一份令牌都不能登录账号。Mini App 在服务端[核验 Telegram 的启动签名](https://core.telegram.org/bots/webapps#validating-data-for-third-party-use)、Bot 身份、配对人、成员资格和时效。启动数据只能使用一次。登录最长一小时，失效后从 Bot 重新打开。Telegram 内启动失败时，关闭后从私聊重新打开。使用普通浏览器时可以选择常规登录。Mini App 是已配对账号的完整客户端，请像保护已登录的手机一样保护 Telegram 账号。

## 在手机上使用

| 操作       | 方法                                                                                                                                                                                                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 继续交谈   | 直接发文字、语音、照片、相册或文件。回复原消息可接续上下文，选择一段再回复可引用原文。编辑已发送的文字后，点「发送补充」才会新增一条跟进消息。                                                                                                                                        |
| 快捷入口   | `/menu` 打开聊天菜单，`/app` 进入收件箱、搜索、电脑、文件、技能、集成、记忆、语音、审批、保管库、列表，以及账号已启用的应用。`/bots` 按待处理、未读等状态列出同一空间内其他已配对助手，直接打开对应私聊。                                                                             |
| 查看或停止 | `/status` 查看进度、处理其他端留下的请求。用草稿的停止按钮或 `/stop` 中断。多个任务同时运行时选择具体任务。任务失败时，卡片会写明原因，并给出重试、切换模型等入口。`/retry` 重试允许重试的失败任务。                                                                                                                                          |
| 回答与审批 | 点选项或引用问题回答。多选可以勾选后提交，也能点「补充文字」。普通问题的已选项会保留在原卡片上。普通审批可允许一次或拒绝。完整草稿、凭据、验证码及复杂表单在 Mini App 处理。不要在 Telegram 中发送密钥。                                                                              |
| 历史       | `/history`、`/pins`、`/search 关键词`。单发 `/search` 后可回复搜索提示。打开消息可翻页读长文、取出附件或回应表情。引用一条消息发送 `/pin` 可切换置顶。`/export` 导出会话。                                                                                                            |
| 已读和通知 | `/read` 同步已送达的阅读进度，引用消息可指定位置。`/unread` 标为未读。`/alerts` 在所有设备上置顶会话、静音或暂缓提醒。`/settings` 单独调整 Telegram 静音、详细进度、语音和菜单语言。                                                                                                  |
| 模型       | `/model` 从现有连接选择模型，`/thinking` 调整支持的思考强度。连接凭据在 Rakazo 的设置中管理。                                                                                                                                                                                         |
| 定时任务   | `/tasks` 查看下次运行时间、投递目标和执行历史，立即运行、暂停、启用或仅停止本次执行。点「编辑任务」修改计划、模型和结果去向。只发到群的任务不会将运行预览发回私聊。                                                                                                                   |
| 文件       | `/files` 查看当前会话或群的文件。可以筛选助手发送的文件、选择同名文件的版本，引用下载的文件继续提问。超出 [Telegram Bot API 下载限制](https://core.telegram.org/bots/api#getfile)的附件请在 Mini App 的会话里直接上传。大型成果可从文件页打开。服务器自己的附件大小和数量限制仍适用。 |
| 语音与电脑 | 在 Rakazo 的语音设置选择服务。引用回复发 `/listen`，或启用语音自动回复。没有转写能力时会保留原语音文件。`/computer` 打开电脑入口，唤醒和接管仍需本人操作。                                                                                                                            |

从私聊打开 Mini App 的文件库后，点文件名进入预览。用版本菜单选好文件，再点「分享到 Telegram」，就会在这个助手的私聊收到原始文件。可以直接引用它继续提问。群文件和其他助手的文件不会显示这个按钮。下载时无需生成公开链接。

用 Telegram 的附件菜单发送固定位置、地点或联系人。点「发送」才会将坐标、地点名称和地址，或联系人的姓名和电话发到当前 Rakazo 会话。确认按钮有效五分钟。实时位置、名片备注和其他通讯录字段不会转发。

引用一条消息发送 `/react` 可以选择表情。直接引用并回复 👍、👎、❤️、😂、🎉 或 😮 也会同步为表情回应。与 Web 一样，回应可能让助手继续工作，例如在等待接管的消息上回 👍 会交还电脑控制权。授权操作仍需明确确认。表情会保留在会话中。

助手的回复默认按空行分成多条消息发送，列表、代码和表格保持完整。只有第一条会响铃，按钮在最后一条，引用其中任意一条都会接上原回复。私聊最多分成 10 条，群聊最多 4 条，更多内容会合并。可在 `/settings` 或助手的 Telegram 设置里关闭，已发出的消息不变。

长回复、表格、标题和代码优先使用 [Telegram 富消息](https://core.telegram.org/bots/api#rich-messages)。接口不支持或格式不兼容时会按普通消息分段。带附件的富消息也能发给助手。

完整执行过程默认开启。任务结束后点「执行详情」可分段查看每一步和完整备注。Telegram 私聊支持时会显示可停止的[临时草稿](https://core.telegram.org/bots/api#sendmessagedraft)，最终答复单独保存。群聊和不支持草稿的客户端使用原位更新的进度卡。阅读长回复时可分段继续朗读。缺少转写或合成服务时，可随时改用文字。

## 连接自己的私人群

1. 先完成 2 到 10 个助手的私聊配对。在 Telegram 建立只有你和这些 Bot 的私人群。你必须是群主。`/groups` 中的按钮可以把当前 Bot 加入群。
2. 把一个助手设为管理员，让它能收普通消息并核对成员。在这个助手的私聊发 `/groups`，点「选择已有群」，用 [Telegram 的选群按钮](https://core.telegram.org/bots/api#keyboardbuttonrequestchat)选择群。五分钟内有效，可发 `/cancel` 取消。不支持选群的客户端可在群里发送 `/bind@助手的用户名`，把用户名替换成实际的 Bot 用户名。建议指定一个接收入口。
3. 回到这个 Bot 的私聊，核对群名和成员。选择成员完全匹配的已有 Rakazo 群，或在没有匹配群时点「新建并连接」。连接只同步此后的消息。
4. 普通消息沿用 Rakazo 的群聊分发规则。用 Telegram 的 `@用户名` 点名，或引用某个助手的回复继续问。群内入口会先转到已配对私聊，然后再打开 Mini App。定时任务需要在任务编辑器里单独选定目标群。

在群内发送 `/menu` 可以看当前任务、历史消息、置顶和已读状态，也可搜索本群。在助手私聊里发 `/groups` 能看连接状态，进入 Rakazo 群聊或解除关联。有消息记录的[超级群](https://core.telegram.org/api/links#message-links)还可直接跳到 Telegram 里最近一条已同步的消息。

群公开、有额外成员、与频道关联、助手集合发生变化或无法核实成员时，客户端会阻止投递。已暂停的群在恢复为私人群并核对成员后重新发送 `/bind`。恢复从新的位置开始，不补发暂停期间的私密消息。不要把已经有历史记录的群交给其他人，暂停同步不能撤回 Telegram 已经收到的内容。

## 停用与排查

- **没收到配对码**。检查是否由正确账号在私聊点击尚未过期的链接。用「更多操作 → 检查连接」排查令牌、网络、机器人被屏蔽和重复收件。其他长轮询程序会造成冲突。
- **菜单没更新**。Telegram 更新菜单有时需要几分钟。先在私聊发 `/menu` 或 `/app`，点卡片里的「打开 Rakazo」或「打开当前会话」即可继续。确认站点有 HTTPS 后，在助手设置里选「检查连接」，会重新写入并核对这个私聊的菜单按钮。
- **需要换手机或重新授权**。同一 Telegram 账号换设备无需重配。要重置授权，从仍已登录的 Web 或桌面端选「重新配对」。它会保留加密令牌和 Rakazo 历史，结束当前 Mini App 登录并解除关联群。已换令牌时用「更换令牌」。账号还有其他助手连接时，重新配对仍需使用同一个 Telegram 账号。
- **一键停止同步**。在助手的 Telegram 设置里选「断开」并确认。撤销立即在 Rakazo 生效，Telegram 端菜单清理依赖 Bot API 可用。取消一个群可单独选「解除关联」。同步名称和头像需要额外确认，因为 Bot 资料对外可见。
- **平台边界**。Telegram 不提供通用的已读、撤回和编辑同步。删除 Telegram 消息不会删除 Rakazo 记录，反过来也一样。原生表情只在平台发来受支持的反应事件时同步。来电可以在私聊里拒接，接听会打开 Mini App。通话依赖客户端内置浏览器的麦克风能力，无法提供系统来电或锁屏后台通话。必要时请在已登录的浏览器继续。
- **投递恢复**。API 进程按 Bot 持有数据库租约。收件位置、会话事件位置和消息对应关系会持久化。断线后从保存的位置继续。相同的入站消息不会重复启动任务。若 Telegram 已接受发件但连接在确认返回前中断，外发仍可能出现重复。不要让两个独立数据库同时消费同一令牌。

## 升级与回退

以下是日后主动部署的步骤。先备份 [PostgreSQL、文件和密钥](../self-host-backups.md)，记录当前镜像、Compose 文件及项目名。保留原部署的 `.env`、数据库和卷。升级跨度较大时先在隔离副本演练迁移。等正在执行的工作结束，确认助手电脑的文件已保存，再从客户端正常停止电脑。回退前同样处理。

在 `personal` 分支的干净源码目录构建，使用目标机器架构。使用本地目录作为 Docker 构建上下文，以便 `.dockerignore` 生效。内存有限时，在另一台机器上构建镜像，再导入到服务器，避免构建时挤占运行中服务的资源。

```bash
git switch personal
git status --short
revision=$(git rev-parse HEAD)
docker build --file infra/compose/Dockerfile --build-arg GIT_SHA="$revision" \
  --tag "rakazo-personal:$revision" .
```

### 可选的离线镜像

如果已有匹配 CPU 架构的个人版镜像压缩包，先在接收端核对同包的 SHA-256 清单，再用 `docker image load --input 镜像文件名.tar.gz` 加载。加载镜像只会将镜像放进本机的 Docker 镜像库。运行中的容器仍保持原版本。确认加载结果中的 `rakazo-personal` 标签和完整 Git 提交一致。

自行跨架构构建时，在上面的 `docker build` 命令添加目标平台参数，例如 `--platform linux/amd64`。在构建机用下列命令导出，传输时只需要镜像包与校验文件。

```bash
set -o pipefail
archive="rakazo-personal-${revision}.tar.gz"
docker image save "rakazo-personal:$revision" | gzip -1 > "$archive"
shasum -a 256 "$archive" > SHA256SUMS
```

### 保留上个版本的回退窗口

使用 `docker-compose.images.yml` 的单实例部署，在原安装目录、旧服务运行时记录旧镜像的迁移清单。清单只包含目录名。迁移程序用它判断哪些延后执行的删除操作仍要保留，避免第二次尝试升级就提前删除旧版依赖的数据。若有多个不同版本的 API 或 Worker 同时运行，请用[原升级流程](./self-host-upgrading.md)处理各版本共同具备的迁移。

```bash
old_api=$(docker compose --env-file .env -f docker-compose.images.yml ps -q api)
old_image=$(docker inspect --format '{{.Image}}' "$old_api")
docker run --rm --pull never --network none --entrypoint node "$old_image" -e '
  const dir="/app/packages/db/prisma/migrations"
  console.log(require("node:fs").readdirSync(dir,{withFileTypes:true})
    .filter(d=>d.isDirectory()).map(d=>d.name).sort().join(","))' \
  > before-personal.migrations
```

确认清单非空，再在原安装的 `.env` 里把 `RAKAZO_IMAGE` 设为 `rakazo-personal`，把 `RAKAZO_IMAGE_TAG` 设为刚构建的版本。保留其余设置。确认所需镜像都在目标机上缓存后，在相同项目下执行以下命令。升级失败重试时复用刚才保存的清单。下次升级前从届时运行的版本重新生成，勿把清单长期写在 `.env` 里。

```bash
test -s before-personal.migrations &&
  docker compose --env-file .env -f docker-compose.images.yml config --quiet &&
  RAKAZO_DEPLOYED_MIGRATIONS="$(cat before-personal.migrations)" \
    docker compose --env-file .env -f docker-compose.images.yml \
    up -d --pull never --wait api worker web
```

切换后先检查能否读取老会话、打开已保存的文件、看到原有群和定时任务，并确认发消息能收到回复，再连接 Telegram。

源码部署或使用自定义覆盖文件时，沿用当前项目名和 Compose 文件组合，按[原升级流程](./self-host-upgrading.md)统一替换依赖同一应用镜像的服务，包括迁移、API、Worker、Web 和使用该镜像的 supervisor。避免在个人分支上启用会覆盖自定义镜像的上游自动升级。不要将旧版环境文件替换为空白示例。

回退时先断开客户端，再把镜像设置恢复为上一次的版本，按原项目的升级方式重建服务。Telegram 增量表和可空会话关联可留在库中，旧版本不会使用它们。不要删除数据卷。若其他上游迁移与目标旧版不兼容，按备份文档恢复已验证的快照。

后续跟进上游可先用 `git fetch upstream main` 和 `git merge-tree --write-tree HEAD upstream/main` 检查冲突。逐项核对已单独合并过的功能和数据库迁移，再在 `personal` 上合入上游。不要用硬重置覆盖个人分支。
