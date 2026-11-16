"""Worklog whole-file validation; one process and one read per Topic category."""

import re
import sys
from pathlib import Path


UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
TIME = re.compile(r"[0-9]{8} [0-9]{6}")
TOPIC = r"[a-z][a-z0-9_-]*#[a-z0-9][a-z0-9_-]*"
TOPICS = re.compile(rf"{TOPIC}(\|{TOPIC})*")
STATUSES = {"pending", "processing", "paused", "blocked", "completed", "cancelled", "failed"}
HEADER = "uuid,time,status,topics,task"


def plain_field(name, value):
    if not value:
        raise ValueError(f"{name} 不得为空")
    if any(char in value for char in ',"\\'):
        raise ValueError(f"{name} 不得包含 ASCII 逗号、英文双引号或反斜杠")
    if "\n" in value:
        raise ValueError(f"{name} 不得包含换行")


class TopicRegistry:
    def __init__(self, directory):
        self.directory = directory
        self.categories = {}

    def names(self, category):
        if category not in self.categories:
            filename = f"topic_category_{category}.md"
            file = self.directory / filename
            if not file.is_file():
                raise ValueError(f"Topic 分类文档不存在：{filename}")
            lines = file.read_bytes().decode("utf-8").split("\n")
            names = set()
            if lines[0] == "---" and "---" in lines[1:]:
                metadata = lines[1:lines.index("---", 1)]
                if f"category: {category}" in metadata:
                    names = {line[len("  - name: "):] for line in metadata
                             if line.startswith("  - name: ")}
            self.categories[category] = names
        return self.categories[category]

    def validate(self, value):
        plain_field("topics", value)
        if not TOPICS.fullmatch(value):
            raise ValueError("Topic 格式必须是 category#term，多个 Topic 使用 | 分隔")
        seen = set()
        for topic in value.split("|"):
            if topic in seen:
                raise ValueError(f"Topic 不得重复：{topic}")
            seen.add(topic)
            if topic not in self.names(topic.split("#", 1)[0]):
                raise ValueError(f"Topic 尚未登记：{topic}")


def validate(file, topics_directory):
    # Split only on LF: do not reinterpret Unicode line separators in task text.
    lines = file.read_bytes().decode("utf-8").split("\n")
    if lines[-1] == "":
        lines.pop()
    if not lines:
        raise ValueError("流水账为空")
    if lines[0] != HEADER:
        raise ValueError("流水账表头不正确")
    registry = TopicRegistry(topics_directory)
    for number, line in enumerate(lines[1:], 2):
        fields = line.split(",")
        if len(fields) != 5:
            raise ValueError(f"第 {number} 行不是五列")
        uuid, timestamp, status, topics, task = fields
        if not UUID.fullmatch(uuid):
            raise ValueError("UUID 必须是小写 UUID v4")
        if not TIME.fullmatch(timestamp):
            raise ValueError("时间格式必须是 yyyyMMdd HHmmss")
        if status not in STATUSES:
            raise ValueError(f"未知状态：{status}")
        registry.validate(topics)
        plain_field("task", task)


if __name__ == "__main__":
    try:
        if len(sys.argv) != 3:
            raise ValueError("内部校验器需要流水账路径与 Topic 目录")
        validate(Path(sys.argv[1]), Path(sys.argv[2]))
    except (OSError, UnicodeError, ValueError) as error:
        print(f"worklog: {error}", file=sys.stderr)
        sys.exit(1)
