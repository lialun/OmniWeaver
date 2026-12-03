# 图片与视频存储建议

结合当前单进程、自托管、Docker Compose 部署方式，建议继续使用本地文件存储，通过 Docker volume 或 bind mount 持久化。当前阶段无需新增对象存储服务。媒体字节保存在文件系统；PostgreSQL 保存条目、资产 ID 和关联信息。

## 当前已经具备

- `ctx.assets.download(url, options)` 通过受控 HTTP 下载文件，支持来源代理、凭据注入和网络限制；动态采集代码不能直接访问宿主文件系统。
- `ctx.assets.put({ base64, contentType })` 将已经取得的内嵌图片、接口附件或生成文件登记为受管资源。每次最多 1 MiB 解码后字节，只接受规范 base64 和无参数 MIME 类型；继承当前来源/预览范围，并与下载共用整轮字节配额。它不发起网络请求，不接受宿主路径或其它来源 ID。
- `packages/collector-sdk/src/host/assets.ts` 实现 `AssetStore`：按 SHA-256 内容寻址、去重，媒体文件旁边保存 JSON 元数据。
- `ASSETS_DIR` 配置存储根目录；当前 Compose 将宿主机 `data/assets/` 挂到 `/app/data/assets`；数据库文件位于 `data/postgres/`，浏览器状态位于 `data/browser/`。
- `GET /api/assets/:id` 通过认证读取文件；采集代码只拿到 `{ assetId, contentType, bytes, sha256 }`，条目可在 `extra` 中保存资产引用。
- 浏览器的 `page.download({ url, maxBytes })` 默认单文件 64 MiB，可把 `maxBytes` 设为最多 1 GiB；超过 64 MiB 时流式落盘。直接 HTTP 的 `ctx.assets.download` 单文件与每轮累计默认均为 1 GiB。普通采集、预览和上报解析的资产请求均使用相同二进制上限；正式与预览存储逐块校验大小、计算哈希，不把整个大文件放进内存。普通 HTTP 文本响应仍限制为 8 MiB。
- 认证媒体接口支持 HTTP Range。视频播放器可以读取所需片段和跳转进度。

示例（采集器内部）：

```ts
const image = await ctx.assets.download(imageUrl);
return [{
  externalId: stableId,
  title,
  url: originalUrl,
  extra: { images: [image] },
}];
```

普通新闻默认采集完整文字与图片；音视频保留原始链接，按来源明确启用后再下载。保存资产以后必须返回带 `assetId` 的条目，否则文件虽已下载，但没有条目引用。相同字节去重不代表免下载，目前仍需先下载再计算哈希。容量上限不保证任意大小的资源都能在整轮执行截止时间内完成。

## Docker 如何挂载

当前 Compose 已使用统一的仓库 `data/` 目录，按用途分别挂载：

```yaml
services:
  db:
    volumes:
      - ./data/postgres:/var/lib/postgresql/data
  server:
    volumes:
      - ./data/assets:/app/data/assets
      - ./data/icons:/app/data/icons
      - ./data/browser:/app/data/browser
```

`ASSETS_DIR=/app/data/assets`，宿主机图片、视频及附件均位于 `data/assets/`，通过资产 ID 区分，不按媒体类型拆目录。来源图标单独保存在 `data/icons/`，由手动/定时采集补全，成功获取后永久复用。失败只在内存等待一天，到期后的下一次采集再试，展示接口只读本地文件。数据库目录只挂给数据库容器。数据和浏览器状态不进入 Git 或 Docker 构建上下文。

已有命名卷、旧 `.data` 或开发机 PostgreSQL 的内容不会自动迁入新目录。切换前停止写入、备份和迁移数据，参见 [开发指南](development.md#docker-打包与运行)。Linux 还需保证应用目录对 UID/GID 1000 可写。不要在旧卷未迁移时直接启动一个空数据库并把它当成原数据库。

命名卷由 Docker 管理，bind mount 使用明确的宿主目录；两者都需要备份。备份范围应包括 PostgreSQL 和完整媒体目录（含 JSON 元数据），并在暂停采集写入的窗口内建立一致快照。定期做恢复验证。参见 [Docker volumes](https://docs.docker.com/engine/storage/volumes/) 和 [bind mounts](https://docs.docker.com/engine/storage/bind-mounts/)。

## 经常保存视频时，优先补齐什么

1. **关联和回收**：删除条目时解除该条目独占的媒体归属。当前来源内其他条目的媒体引用，以及其他来源持有的共享文件仍可使用。后续采集遇到被排除的条目时，收尾阶段也会清理它未被其他条目使用的来源媒体。上报回执及其可重放的资产有独立的生命周期。
2. **磁盘管理**。在「系统设置 → 存储管理」查看媒体磁盘余量和各来源用量。余量达到保留线时，宿主拦截新增媒体写入，释放足够空间后下一次写入恢复。 [存储管理与 API](development.md#存储管理)

这两项能力沿用当前文件存储。未被任何条目关联的永久资产，还有待建立完整的持有者记录与回收机制。

MP4 等直链下载与 HLS/DASH 归档是不同任务。后者还涉及清单、分片、合并和可能的转码；当前 `assets.download` 不会自动把播放页或 m3u8 转成视频文件。确实需要时再增加受控宿主能力，采集代码仍只提交参数、接收资产 ID。

## 何时改用对象存储

当媒体需要脱离应用主机扩容、多实例共享、远程备份/CDN，或不希望自行维护磁盘时，再接入 S3/兼容 S3 的托管服务。保留现有 `AssetStore` 边界，提供直接的对象存储实现即可，无需构建通用插件系统。数据库存对象 key 与关联，读取使用认证代理或短期签名 URL；不要长期持久化会过期的签名 URL。

大对象应使用分片上传，并清理中断上传的分片；见 [S3 multipart upload](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpuoverview.html)。同一机器额外部署一个对象存储容器，数据仍落在该机器磁盘上，并不会自动获得独立备份或高可用；是否值得引入取决于是否真的需要 S3 协议。

本地 data 目录、Compose 挂载、流式传输、Range 和来源删除时的共享资产回收已实现。通用无引用资产巡检和对象存储后端仍是后续建议。

## 图片相似度

资产 ID 的 SHA-256 仍用于文件完整性和精确去重。任务可通过只读工具 `assets_image_fingerprint` 获取 JPEG、PNG、WebP 的感知指纹与宽高，在本地筛选压缩、缩放后的近似图片，不消耗模型 token。任务须显式声明该工具授权；图片字节不进入任务代码或运行记录。

指纹不是文字、身份或业务语义相同的保证。阈值和近期候选范围由任务定义；不支持、低细节或无法读取时返回空指纹，继续正常识别。近似复用保留当前原图及匹配来源，并与人物、时间、会话等材料去重分开。无需为了简单重复过滤引入额外模型复核。

