# JMComic · Telegram 私人漫画书库

在 Telegram 里搜索、收藏、在线阅读 JM 漫画。想长期保存的作品可以一键生成 PDF，发到你自己的私有频道。

- **Bot 私聊**：发 JM 号或关键词就能查作品、收藏、上传精选。
- **Mini App 书架**：在 Telegram 里直接打开，书架、搜索、阅读、任务都在里面，不用先下载整本。
- **精选频道**：满意的作品生成 PDF 存到私有频道，JM 下架了也还能看。

> [!IMPORTANT]
> 本项目只供个人或少量授权用户自用，不面向公众提供下载服务。请只访问和保存你有权访问的内容。

## 功能

| 功能 | 说明 |
| --- | --- |
| 搜索 | Bot 里发关键词或 JM 号；书架的搜索页还支持按作品、作者、标签、角色搜索，排序、排行榜、分类浏览 |
| 在线阅读 | 点“在线阅读”直接打开，边看边加载。默认上下滑动，可切换为左右翻页；右侧进度条拖动跳页；阅读进度自动保存 |
| 收藏夹 | 可建多个收藏夹，按用户分开。收藏只是记下来，不会触发下载 |
| 上传精选 | 把整本生成 PDF（过大时自动分卷）发到精选频道，在 Telegram 里点开就能看 |
| JM 收藏夹同步 | 填入 JM 账号后，可把 JM 收藏夹同步过来，支持每日自动同步；也可以把新收藏反向加到 JM 账号（默认关闭） |
| 多用户 | 白名单制，所有者可以在 Bot 里增删用户 |
| 自动维护 | jmcomic 库每天自动检查更新，升级后自检，失败自动回滚；缓存自动清理 |

## 工作方式

```text
手机 Telegram（Bot 私聊 + Mini App 书架）
        │  HTTPS
   你的服务器（jmcomic 服务）
        │                     │
   JM 接口和图片          Telegram 精选频道（PDF）
```

- 阅读时由服务器从 JM 取图并短期缓存（默认上限 2GB，7 天没打开的自动删除），手机端负责还原图片。
- 漫画内容不长期保存在服务器上。**没上传精选的作品，JM 取不到时就看不了**，想长期保留的请上传精选。

## 部署

### 1. 准备

**服务器**

- Linux + systemd，推荐 Ubuntu 22.04 / 24.04；Python 3.10 及以上（实测 3.12）。
- 1 核 CPU、2GB 内存即可，磁盘至少留出 3GB（缓存默认上限 2GB）。
- 能访问 JM 的移动端接口（部分地区的 IP 会被拒绝）和 Telegram。
- 一个指向这台服务器的 HTTPS 域名，用作阅读页地址（Telegram Mini App 要求 HTTPS）。推荐套 Cloudflare 代理。
- 已安装 nginx、git、curl 和 Python venv：

  ```bash
  sudo apt install -y git curl nginx python3-venv
  ```

**Telegram**

| 需要的东西 | 获取方式 |
| --- | --- |
| Bot Token | 在 [@BotFather](https://t.me/BotFather) 用 `/newbot` 创建 Bot |
| `api_id` / `api_hash` | 登录 [my.telegram.org](https://my.telegram.org) → API development tools |
| 精选频道 ID | 新建一个**私有频道**，把 Bot 设为管理员（需要发消息、删除消息权限）。ID 形如 `-100xxxxxxxxxx`，可以把频道里的一条消息转发给 [@userinfobot](https://t.me/userinfobot) 之类的 Bot 查看 |
| 你的用户 ID | 给 [@userinfobot](https://t.me/userinfobot) 发消息即可看到，纯数字 |

### 2. 安装

```bash
git clone https://github.com/eyewaterrr/jmcomic.git ~/projects/jmcomic
cd ~/projects/jmcomic
sudo deploy/install.sh
```

> [!NOTE]
> v3 的代码合并进 `main` 之前，请先切到最新分支再安装：`git checkout feat/v3-hardening`。

`install.sh` 会：

- 创建系统用户 `jmcomic`，把代码装到 `/opt/jmcomic`，并建立独立的 Python 环境；
- 生成配置文件 `/etc/jmcomic/jmcomic.env`（已存在时不会覆盖）；
- 安装 systemd 服务，并启用 jmcomic 每日自动更新。

它**不会**自动启动或重启主服务。

### 3. 填写配置

```bash
sudo nano /etc/jmcomic/jmcomic.env
```

必填项：

| 配置 | 说明 |
| --- | --- |
| `TG_BOT_TOKEN` | Bot Token |
| `TG_API_ID`、`TG_API_HASH` | my.telegram.org 申请的 api_id / api_hash |
| `TG_FAV_CHANNEL_ID` | 精选频道 ID，形如 `-100xxxxxxxxxx` |
| `TG_OWNER_ID` | 你的 Telegram 用户 ID，自动成为所有者和白名单第一位 |
| `JM_PUBLIC_URL` | 阅读页网址，如 `https://comic.example.com`，不带结尾斜杠。留空则不显示“在线阅读”和“书架”按钮 |

可选项（不填就用默认值）：

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `JM_USERNAME`、`JM_PASSWORD` | 空 | JM 账号，用于同步 JM 收藏夹，只保存在这台服务器上 |
| `JM_HTTP_PORT` | `8730` | 阅读页本地端口，nginx 反代到这里 |
| `JM_CACHE_MB` | `2048` | 图片缓存上限（MB） |
| `JM_CACHE_DAYS` | `7` | 超过多少天没打开的章节从缓存删除 |
| `JM_READ_AHEAD` | `20` | 阅读时往后预读的页数 |
| `JM_IMAGE_THREADS` | `4` | 同时从 JM 下载的图片数，单核机器不建议调大 |
| `JM_PDF_QUALITY` | `85` | 精选 PDF 的 JPEG 质量 |
| `JM_PDF_VOLUME_MB` | `300` | 精选 PDF 单卷上限（MB），超过自动分卷 |

修改配置后需要重启服务：`sudo systemctl restart jmcomic`。

### 4. 配置 nginx

以 [`deploy/nginx-jmcomic.conf`](deploy/nginx-jmcomic.conf) 为模板：

```bash
sudo cp deploy/nginx-jmcomic.conf /etc/nginx/sites-available/jmcomic
sudo nano /etc/nginx/sites-available/jmcomic      # 替换 __DOMAIN__、__CERT__、__KEY__
sudo ln -s /etc/nginx/sites-available/jmcomic /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

> [!WARNING]
> 模板里的 `include /etc/nginx/cloudflare-realip.conf;` 和 `if ($cf_origin_ok = 0) ...` 两行用于“只允许 Cloudflare 回源”，依赖你服务器上已有的配置。如果没有这份配置，请删掉这两行，或换成你自己的访问限制，否则 `nginx -t` 会报错。

使用 Cloudflare 时，在 Cloudflare 里为阅读页子域名添加记录并开启代理（橙色云朵）。

### 5. 启动

```bash
sudo systemctl enable --now jmcomic
journalctl -u jmcomic -f        # 看到 “Bot @xxx 已登录” 即启动成功
```

### 6. 在 BotFather 启用 Mini App

精选频道帖子上的“在线阅读”按钮需要启用 Main Mini App 才能打开：

1. 在 @BotFather 发送 `/mybots`，选择你的 Bot。
2. 进入 **Bot Settings → Configure Mini App → Enable Mini App**。
3. 发送阅读页网址（即 `JM_PUBLIC_URL`）。

Bot 私聊里的按钮和左下角的“书架”菜单不依赖这一步。

### 7. 验证

给 Bot 发 `/start`，能看到使用说明和“打开书架”按钮；再发 `/status`，能看到运行状态、版本和缓存信息，就部署完成了。

## 使用

### Bot 私聊

直接发送：

| 发送内容 | 效果 |
| --- | --- |
| 一个 JM 号 | 显示作品详情（带封面），可在线阅读、收藏、上传精选。支持 `1485198`、`JM1485198`、`#JM1485198`、`禁漫 1485198`、全角数字、作品链接等写法 |
| 多个 JM 号 | 用空格、逗号或换行隔开，可以一起收藏 |
| 其他文字 | 按关键词搜索 |

命令：

| 命令 | 说明 |
| --- | --- |
| `/library` | 打开书架 |
| `/jobs` | 查看任务（上传精选的进度） |
| `/author 作者名` | 按作者搜索（作品详情里也可以直接点作者） |
| `/search 关键词` | 按关键词搜索 |
| `/help` | 使用说明 |

仅所有者可用：

| 命令 | 说明 |
| --- | --- |
| `/status` | 运行状态、版本、缓存和流量 |
| `/jmsync` | 同步 JM 账号收藏夹 |
| `/users` | 查看用户 |
| `/adduser 用户ID` | 添加用户（对方需先给 Bot 发一条消息才能收到通知） |
| `/deluser 用户ID` | 删除用户 |
| `/remove JM号` | 删除这本的精选，或清理失败任务的残留 |

不在白名单里的用户发消息，Bot 不会回应。

### 书架（Mini App）

从 Bot 左下角的“书架”菜单或“打开书架”按钮进入：

- **书架**：收藏过和读过的作品，可按全部 / 已收藏 / 未收藏筛选，按收藏夹分组；收藏夹的新建、改名、删除也在这里。
- **搜索**：按作品、作者、标签、角色搜索，支持排序、时间筛选、排行榜和分类浏览，滚动自动加载。
- **作品页**：查看章节，收藏或取消收藏，上传精选并查看进度。
- **阅读器**：默认上下滑动，可切换左右翻页；滚动时右侧出现进度条，拖动可跳页；阅读进度自动保存，下次接着看。
- **任务**：查看上传精选的任务进度。

### 上传精选

在 Bot 的作品详情或书架的作品页点“上传精选”。服务器会取齐整本图片，生成 PDF（超过单卷上限时分卷），发到精选频道。每条帖子带“在线阅读”按钮。

### 同步 JM 收藏夹

1. 在配置里填写 `JM_USERNAME`、`JM_PASSWORD`，重启服务。
2. 在 Bot 里发 `/jmsync`，确认统计后点“开始同步”。JM 的收藏夹会以“JM·”开头出现在书架里。同步只改这些收藏夹，不会下载或生成 PDF。
3. 同一条消息里可以打开“每日自动同步”和“反向同步到 JM”（新收藏自动加进 JM 账号的默认收藏，只加不删，默认关闭）。

## 日常维护

```bash
systemctl status jmcomic              # 查看状态
journalctl -u jmcomic -f              # 实时日志
sudo systemctl restart jmcomic        # 重启
```

**更新到最新版：**

```bash
cd ~/projects/jmcomic && git pull
sudo deploy/install.sh
sudo systemctl restart jmcomic
```

从 v1.1 升级时，数据库会在启动时自动迁移（会先留一份备份），详细步骤见 [运维手册](docs/operations.md#4-从-v11-升级到-v3)。

**jmcomic 自动更新：** 每天 04:30 检查一次，从 JM 下载出错时也会立即检查。同一大版本内自动升级并自检，自检失败自动装回原版本；遇到大版本只私聊提醒你。

```bash
sudo systemctl start jmcomic-update                               # 立即检查一次
sudo systemctl disable --now jmcomic-update.timer jmcomic-update.path   # 暂停自动更新
```

**备份：** 需要备份的只有 `/var/lib/jmcomic/jmshelf.db`（数据库）和 `/etc/jmcomic/`（配置）。另外每本作品在 `/var/lib/jmcomic/meta/` 有一份元数据 JSON，可用于迁移到新服务器后恢复，方法见 [运维手册](docs/operations.md#8-备份与恢复)。图片缓存不用备份。

**文件位置：**

| 位置 | 内容 |
| --- | --- |
| `/opt/jmcomic` | 程序和 Python 环境 |
| `/etc/jmcomic/jmcomic.env` | 配置和密钥 |
| `/var/lib/jmcomic` | 数据库、Bot 登录凭证、缓存、封面、元数据 |

**卸载：**

```bash
sudo systemctl disable --now jmcomic jmcomic-update.timer jmcomic-update.path
sudo rm /etc/systemd/system/jmcomic.service /etc/systemd/system/jmcomic-update.* && sudo systemctl daemon-reload
sudo rm /etc/nginx/sites-enabled/jmcomic /etc/nginx/sites-available/jmcomic && sudo systemctl reload nginx
```

确认不再需要后，再删除 `/var/lib/jmcomic`、`/etc/jmcomic`、`/opt/jmcomic`。

## 常见问题

**Bot 不回复？**
确认发消息的账号在白名单里（所有者就是 `TG_OWNER_ID`），再看 `journalctl -u jmcomic -n 50` 有没有报错。

**没有“在线阅读”或“书架”按钮？**
`JM_PUBLIC_URL` 没填。填好后重启服务。

**频道帖子上的“在线阅读”点了打不开？**
还没在 BotFather 启用 Main Mini App，见部署第 6 步。

**阅读页打不开或一直转圈？**
检查域名解析、证书和 nginx 配置（`sudo nginx -t`），以及服务是否在运行。

**某本作品看不了？**
阅读依赖 JM 在线。JM 下架或暂时访问不了的作品，只有已上传精选的才能在频道里看。

**用脚本测试接口返回 403？**
套了 Cloudflare 时，Python 自带的请求库会被当成爬虫拦下，请用 curl 或浏览器测试。手机 Telegram 里打开不受影响。

## 更多文档

- [运维手册](docs/operations.md)：完整的运维命令、升级、备份恢复、缓存调整
- [设计说明](docs/architecture.md)、[进度](docs/progress.md)、[后续计划](docs/roadmap.md)、[服务器实测数据](docs/environment.md)

## 致谢

- [JMComic-Crawler-Python](https://github.com/hect0x7/JMComic-Crawler-Python)：JM 内容获取
- [Telethon](https://codeberg.org/Lonami/Telethon)：Telegram MTProto 客户端
- [img2pdf](https://gitlab.mister-muffin.de/josch/img2pdf)：无损生成 PDF

本项目与以上项目没有官方合作关系。
