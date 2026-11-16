# 通用工具

依赖 Python 3.9+ 标准库、POSIX sh 和常见命令行工具。工具按自身位置定位数据，不依赖安装绝对路径；脚本可用 sh 或 python3 显式调用，避免执行位或共享存储 noexec 问题。

- worklog.sh 与 worklog_validate.py 必须一起保留，负责 add、update、validate；详见 ../worklog.md。
- knowledge-query 按 Topic 布尔表达式只输出候选路径与 Metadata；支持 AND、OR、NOT、括号，支持 --scope knowledge、notebook、all。无命中成功退出，非法 Topic 或 Metadata 报错。
- knowledge-query 首次运行会创建 .local/knowledge-query/usage.sqlite3，这是本环境产生的新统计，不是迁入历史。
- 在 workshop 下运行 python3 -m unittest discover -s tools/tests，验证工具契约。
