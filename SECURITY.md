# Security / 安全说明

Please report suspected vulnerabilities privately via the repository's Security tab. Do not post credentials, account identifiers, signed links, request headers, backups or production screenshots in public issues. Include the affected version, minimal steps using synthetic data and expected versus observed behavior.

请通过仓库 Security 页私下报告漏洞，使用模拟数据描述版本、复现步骤及预期与实际结果。不要在公开 Issue 中上传日志原件、账号、密钥、签名链接、备份或生产截图。

- Keep R2 private. Use separate credentials for the application, deployment checks and database administration.
- Keep environment files outside the checkout. Replace demo credentials and addresses before deploying.
- If a secret is exposed, revoke or rotate it immediately. Deleting the file alone does not invalidate a credential.
