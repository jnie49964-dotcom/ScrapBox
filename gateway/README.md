# ScrapBox Stateless Privacy Gateway

独立部署在 `/opt/scrapbox/` 的无状态隐私网关（Node.js >= 20，零第三方 npm 依赖）。

## 目录结构

```text
/opt/scrapbox/
├── .env                         # 私密运行配置（权限 600，不入库）
├── .env.example
├── package.json
├── assets/                      # 脱敏本地模型分发文件（支持 HTTP Range 断点续传）
├── data/
│   ├── app-update.json          # 客户端版本清单
│   ├── models-manifest.json     # 模型 SHA-256 下载清单
│   └── tokens.json              # 已签发实例令牌的 SHA-256 哈希
├── deploy/
│   ├── Caddyfile.snippet
│   └── scrapbox-gateway.service
├── src/
│   ├── assets.js
│   ├── config.js
│   ├── limiter.js
│   ├── lookup.js
│   ├── server.js
│   └── translate.js
└── test/
    └── gateway.test.js
```

## 常用运维命令

```bash
# 查看运行状态与无日志访问记录
sudo systemctl status scrapbox-gateway.service
sudo journalctl -u scrapbox-gateway.service -n 50 --no-pager

# 重启网关
sudo systemctl restart scrapbox-gateway.service

# 运行单元测试
cd /opt/scrapbox && npm test
```
