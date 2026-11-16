#!/bin/sh
set -eu
set -f

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
workshop_dir=$(dirname -- "$script_dir")
worklog_file="$workshop_dir/worklog.csv"
topics_dir="$workshop_dir/topics"
lock_dir="$workshop_dir/.worklog.lock"
temp_file=
lock_held=0

usage() {
    cat <<'EOF'
用法：
  worklog.sh add --status <状态> --topics <Topic[|Topic...]> --task <摘要>
  worklog.sh update --uuid <UUID> [--status <状态>] [--topics <Topic[|Topic...]>] [--task <摘要>]
  worklog.sh validate
  worklog.sh --help

说明：
  add       自动生成小写 UUID v4 和当前时间，新增一条事项记录，并把 UUID 输出到标准输出。
  update    按 UUID 更新传入的字段并自动刷新时间；未传入的字段保持不变。
  validate  校验完整流水账，不修改文件。

状态：pending、processing、paused、blocked、completed、cancelled、failed。
Topic 必须已登记在对应的 topics/topic_category_<category>.md 中。
EOF
}

die() {
    printf 'worklog: %s\n' "$*" >&2
    exit 1
}

cleanup() {
    if [ -n "$temp_file" ] && [ -e "$temp_file" ]; then
        rm -f -- "$temp_file"
    fi
    if [ "$lock_held" -eq 1 ]; then
        rmdir -- "$lock_dir" 2>/dev/null || true
    fi
}

acquire_lock() {
    if ! mkdir -- "$lock_dir" 2>/dev/null; then
        if [ -d "$lock_dir" ]; then
            die "流水账正由另一个进程修改，请稍后重试"
        fi
        die "无法创建流水账锁目录：$lock_dir"
    fi
    lock_held=1
    trap cleanup EXIT HUP INT TERM
}

require_option_value() {
    option=$1
    count=$2
    [ "$count" -ge 2 ] || die "$option 缺少参数值"
}

validate_plain_field() {
    field_name=$1
    field_value=$2
    [ -n "$field_value" ] || die "$field_name 不得为空"

    case "$field_value" in
        *','*|*'"'*|*'\'*)
            die "$field_name 不得包含 ASCII 逗号、英文双引号或反斜杠"
            ;;
    esac

    line_count=$(printf '%s\n' "$field_value" | wc -l | tr -d ' ')
    [ "$line_count" -eq 1 ] || die "$field_name 不得包含换行"
}

validate_uuid() {
    uuid_value=$1
    printf '%s\n' "$uuid_value" | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' || die "UUID 必须是小写 UUID v4"
}

validate_time() {
    time_value=$1
    printf '%s\n' "$time_value" | grep -Eq '^[0-9]{8} [0-9]{6}$' || die "时间格式必须是 yyyyMMdd HHmmss"
}

validate_status() {
    status_value=$1
    case "$status_value" in
        pending|processing|paused|blocked|completed|cancelled|failed) ;;
        *) die "未知状态：$status_value" ;;
    esac
}

validate_topics() {
    topics_value=$1
    validate_plain_field "topics" "$topics_value"
    printf '%s\n' "$topics_value" | grep -Eq '^[a-z][a-z0-9_-]*#[a-z0-9][a-z0-9_-]*(\|[a-z][a-z0-9_-]*#[a-z0-9][a-z0-9_-]*)*$' || die "Topic 格式必须是 category#term，多个 Topic 使用 | 分隔"

    old_ifs=$IFS
    IFS='|'
    set -- $topics_value
    IFS=$old_ifs
    seen='|'

    for topic_value do
        case "$seen" in
            *"|$topic_value|"*) die "Topic 不得重复：$topic_value" ;;
        esac
        seen="${seen}${topic_value}|"

        category=${topic_value%%#*}
        category_file="$topics_dir/topic_category_${category}.md"
        [ -f "$category_file" ] || die "Topic 分类文档不存在：topic_category_${category}.md"
        # [CC] Topic 注册信息已迁移到分类文档头部，只在固定注册表内校验。
        awk -v expected_category="$category" -v expected_topic="$topic_value" '
            NR == 1 {
                if ($0 != "---") exit 1
                metadata = 1
                next
            }
            metadata && $0 == "---" {
                closed = 1
                exit
            }
            metadata && $0 == "category: " expected_category {
                category_found = 1
            }
            metadata && $0 == "  - name: " expected_topic {
                topic_found = 1
            }
            END {
                if (!(closed && category_found && topic_found)) exit 1
            }
        ' "$category_file" || die "Topic 尚未登记：$topic_value"
    done
}

validate_file() {
    file=$1
    [ -f "$file" ] || die "流水账文件不存在：$file"
    command -v python3 >/dev/null 2>&1 || die "完整校验需要 python3"
    python3 "$script_dir/worklog_validate.py" "$file" "$topics_dir"
}

new_uuid() {
    command -v uuidgen >/dev/null 2>&1 || die "系统缺少 uuidgen"
    uuidgen | tr '[:upper:]' '[:lower:]'
}

current_time() {
    date '+%Y%m%d %H%M%S'
}

replace_worklog() {
    validate_file "$temp_file"
    chmod 0644 "$temp_file"
    mv -- "$temp_file" "$worklog_file"
    temp_file=
}

add_record() {
    status=
    topics=
    task=

    while [ "$#" -gt 0 ]; do
        case "$1" in
            --status)
                require_option_value "$1" "$#"
                status=$2
                shift 2
                ;;
            --topics)
                require_option_value "$1" "$#"
                topics=$2
                shift 2
                ;;
            --task)
                require_option_value "$1" "$#"
                task=$2
                shift 2
                ;;
            -h|--help)
                usage
                exit 0
                ;;
            *) die "add 不支持参数：$1" ;;
        esac
    done

    [ -n "$status" ] || die "add 必须提供 --status"
    [ -n "$topics" ] || die "add 必须提供 --topics"
    [ -n "$task" ] || die "add 必须提供 --task"
    validate_status "$status"
    validate_topics "$topics"
    validate_plain_field "task" "$task"

    uuid=$(new_uuid)
    validate_uuid "$uuid"
    now=$(current_time)
    validate_time "$now"

    acquire_lock
    validate_file "$worklog_file"
    temp_file=$(mktemp "$workshop_dir/.worklog.csv.XXXXXX")
    awk '{ print }' "$worklog_file" > "$temp_file"
    printf '%s,%s,%s,%s,%s\n' "$uuid" "$now" "$status" "$topics" "$task" >> "$temp_file"
    replace_worklog
    printf '%s\n' "$uuid"
}

update_record() {
    uuid=
    status=
    topics=
    task=
    set_status=0
    set_topics=0
    set_task=0

    while [ "$#" -gt 0 ]; do
        case "$1" in
            --uuid)
                require_option_value "$1" "$#"
                uuid=$2
                shift 2
                ;;
            --status)
                require_option_value "$1" "$#"
                status=$2
                set_status=1
                shift 2
                ;;
            --topics)
                require_option_value "$1" "$#"
                topics=$2
                set_topics=1
                shift 2
                ;;
            --task)
                require_option_value "$1" "$#"
                task=$2
                set_task=1
                shift 2
                ;;
            -h|--help)
                usage
                exit 0
                ;;
            *) die "update 不支持参数：$1" ;;
        esac
    done

    [ -n "$uuid" ] || die "update 必须提供 --uuid"
    [ "$set_status" -eq 1 ] || [ "$set_topics" -eq 1 ] || [ "$set_task" -eq 1 ] || die "update 至少需要提供一个待更新字段"
    validate_uuid "$uuid"
    if [ "$set_status" -eq 1 ]; then validate_status "$status"; fi
    if [ "$set_topics" -eq 1 ]; then validate_topics "$topics"; fi
    if [ "$set_task" -eq 1 ]; then validate_plain_field "task" "$task"; fi
    now=$(current_time)
    validate_time "$now"

    acquire_lock
    validate_file "$worklog_file"
    if ! awk -F',' -v id="$uuid" 'NR > 1 && $1 == id { found = 1; exit } END { exit found ? 0 : 1 }' "$worklog_file"; then
        die "UUID 未找到：$uuid"
    fi

    temp_file=$(mktemp "$workshop_dir/.worklog.csv.XXXXXX")
    awk -F',' -v OFS=',' -v id="$uuid" -v now="$now" -v status="$status" -v topics="$topics" -v task="$task" -v set_status="$set_status" -v set_topics="$set_topics" -v set_task="$set_task" '
        $1 == id {
            $2 = now
            if (set_status == 1) $3 = status
            if (set_topics == 1) $4 = topics
            if (set_task == 1) $5 = task
        }
        { print }
    ' "$worklog_file" > "$temp_file"
    replace_worklog
    printf '%s\n' "$uuid"
}

validate_worklog() {
    [ "$#" -eq 0 ] || die "validate 不接受其他参数"
    acquire_lock
    validate_file "$worklog_file"
    printf 'ok\n'
}

command_name=${1:-}
if [ "$#" -gt 0 ]; then shift; fi

case "$command_name" in
    add) add_record "$@" ;;
    update) update_record "$@" ;;
    validate) validate_worklog "$@" ;;
    -h|--help|help) usage ;;
    '') usage; exit 1 ;;
    *) die "未知命令：$command_name" ;;
esac
