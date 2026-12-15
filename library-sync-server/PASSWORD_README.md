# 入藏密码补丁使用指南

## 日常怎么用

接入后，在收书函输入自己设定的“入藏密码”，点击“解锁入藏”，就可以继续同步待上传的书或放入新书。默认一次解锁有效 4 小时；在线点击“结束入藏”会撤销这次登录。密码模式下不用再填写随机书库钥印。

浏览器的 sessionStorage 只保存临时令牌和到期时间，不保存密码或 GitHub token。服务端验证密码后签发令牌，并在每次上传时检查权限。密码输错、登录过期或已退出时，上传不会写入仓库。本机暂存书继续保留。

## 安装补丁

将 ZIP 解压到现有项目之外，Windows 可右键全部解压，macOS 可双击。让 local agent 先备份 manifest.json 列出的现有文件并保留当前未提交修改。进入当前项目根目录，先检查差异能否应用，再安装。把下面的路径换成实际解压位置。

```bash
git apply --check "/补丁解压目录/changes.patch"
git apply "/补丁解压目录/changes.patch"
```

遇到冲突，让 local agent 对照当前版本人工合并，不要强制覆盖。包内 payload 是改动文件的参考副本，不是完整项目。现有页面素材、藏书和服务依赖继续使用本地版本，包括 `reader-room/vendor/jszip.min.js` 及许可证。

## 本机设置密码

使用 Node 24，在交互式终端进入服务目录。如果没有 `.env`，先依据 `.env.example` 建立私有配置；已有 `.env` 则继续使用，不能用模板覆盖它。

```bash
cd "/实际项目/library-sync-server"
node set-password.mjs --env .env
```

按提示隐藏输入两次密码，长度为 12–128 个 Unicode 字符。脚本把盐化密码摘要写入 `LIBRARY_PASSWORD_HASH`，保留 `.env` 中其他配置，不把明文密码或摘要输出到终端。不能通过命令行参数或管道传入明文密码。现有有效配置应保留，真实 `.env` 不提交到仓库。

修改密码后重启服务。

```bash
node --env-file=.env server.mjs
```

服务器重启会使已有临时会话失效，需要重新输入密码。配置了密码摘要后，旧 `LIBRARY_UPLOAD_KEY` 不能绕过密码；只有未配置摘要的旧服务仍保留原钥印兼容方式。

## 服务仍需一次接入

密码简化了网页操作，后台仍需配置一次 `GITHUB_TOKEN`，授权现有仓库写入，并运行上传服务。不能在前端用一个密码判断代替服务端验证，也不能把仓库 token 放进网页。GitHub Pages 本身不能运行这份 Node 服务，线上需要实际 HTTPS API 地址。

入藏密码是为纸剧场单独设置的密码，不是 GitHub 登录密码。服务端 token 仍由有仓库权限的人在本机私有配置中填写。已有有效授权可以继续使用，不必每次上传都重新申请。网页显示服务未配置或连接失败时，应先检查服务状态，不能反复更换密码来代替接入。

如果原来两本书暂存在 `http://localhost:8080`，让 Node 接替原 Python 服务，继续使用相同地址、浏览器配置和端口。不要改到 8787 或把浏览器地址换成 `127.0.0.1`，否则新来源不能读取原本机书库。

```dotenv
HOST=127.0.0.1
PORT=8080
ALLOWED_ORIGINS=http://localhost:8080
STATIC_ROOT=..
```

这组配置需从 `library-sync-server` 目录启动。若暂存书在 GitHub Pages，则保留原页面来源，在 HTTPS 服务接通后从原页面继续同步。

临时会话和登录限速保存在单个服务进程的内存中。本版按单实例部署；多实例需要共享会话和限速存储。线上必须使用 HTTPS。

## 怎样确认完成

先检查实际接口的 status，需同时满足 `authentication: "password"`、`configured: true`。这只证明配置项已齐备，不代表仓库权限已通过验证。

随后在原页面输入密码，实际同步待上传书，核对提交 SHA 或已核实的重复文件回执，再从远程接口读回并打开正文。手机或其他电脑能从同一 HTTPS 服务读取正文后，才能确认跨设备使用已接通。

目前已通过旧客户端 15 项、密码客户端 17 项、密码服务 14 项、原同步服务 17 项、密码设置 17 项（含终端取消子检查），以及本地 HTTP 集成 1 项检查。根代理重新运行整套测试，Node 测试运行器汇总为 67 项通过、0 失败；其中一个文件内部另汇总 15 项旧客户端检查。集成使用真实客户端、Node 服务和密码验证，GitHub 由内存模拟替代。还验证了实际终端隐藏输入、正常退出和 Ctrl+C 取消。

在补丁安装后的项目根目录可运行 `node --test library-sync-server/test/*.test.mjs` 复查。测试使用临时文件与模拟仓库，不会读取真实 `.env` 或创建远程提交。原服务目录的 `package.json` 与依赖仍须保留。

本补丁尚未在你的云端部署，也没有使用真实仓库凭据完成写入验收。local agent 需在实际环境完成上述接入与上传、读回检查。

## 实现参考

- 密码摘要使用随机盐和 scrypt，参数采用 OWASP 列出的 N=32768、r=8、p=3 配置：https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html
- 密码登录设有服务端尝试次数限制和短期会话：https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html
- GitHub Pages 托管说明：https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages

如果离线时退出，页面会清除本机令牌，但无法保证服务器收到撤销请求；未撤销的令牌仍按原到期时间失效。后台或网络错误会保留待同步书，不会伪装成已入库。
