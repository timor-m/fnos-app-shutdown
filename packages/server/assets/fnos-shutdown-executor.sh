#!/bin/bash
# fnos-shutdown-executor.sh — fnOS「智能关机」root 执行器
#
# 实现依据：fnos-app-shutdown 执行器 ↔ 应用 协作契约 v0.15
#   §3.0–§3.4 文件接口 / §4.1–§4.6 行为规约 / §6 错误处理矩阵
#
# 测试钩子（未列入契约，仅供本机开发联调；默认值与契约 §3.0 一致）：
#   FNOS_SHUTDOWN_DATA_DIR   必填的数据目录（由部署命令写入 cron）
#   FNOS_SHUTDOWN_LOCK_FILE  覆盖锁文件路径（默认 /run/fnos-shutdown.lock），便于非 root 测试

# shellcheck disable=SC2317
# SC2317 豁免理由：check_cpu/check_load/.../net_byte_sum 等函数经 run_all_checks 与 dry_run 中的
# 动态调用（"check_$c"）间接执行，shellcheck 无法跟踪动态分派，误报 unreachable；
# num_le/num_lt 仅被这些检查函数调用，故被级联误报。以上均为 info 级，无真实问题。

set -u

SCRIPT_VERSION="1.3.4"

DATA_DIR="${FNOS_SHUTDOWN_DATA_DIR:-}"
EXEC_DIR=""
CONFIG_FILE=""
SKIP_FILE=""
STATUS_FILE=""
LOG_SESSION_ID=""
LOG_SESSION_STARTED=0
LAST_BUSY_CHECK=""
LAST_BUSY_DETAIL=""
LOCK_FILE="${FNOS_SHUTDOWN_LOCK_FILE:-/run/fnos-shutdown.lock}"
PRIVILEGED_DATA_DIR_FILE="/etc/fnos-shutdown-data-dir"
INSTALLED_EXECUTOR="/usr/local/sbin/fnos-shutdown-executor.sh"
SUDOERS_FILE="/etc/sudoers.d/fnos-shutdown-dry-run"
CRON_FILE="/etc/cron.d/fnos-shutdown"
RESTART_CRON_FILE="/etc/cron.d/fnos-shutdown-restart"
APP_USER="fnos-app-shutdown"

# §3.6 签名自更新：cron root 触发时对比包内脚本版本，验签通过才原子替换自身。
# 信任锚 = 首次 sudo 部署时锚定的内嵌公钥；包内脚本+签名应用用户可写，无私钥无法伪造。
APP_SRC_SCRIPT="${FNOS_SHUTDOWN_SOURCE_SCRIPT:-/var/apps/fnos-app-shutdown/target/server/assets/fnos-shutdown-executor.sh}"
SELF_UPDATE_PUBKEY='-----BEGIN PUBLIC KEY-----
MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEAz0OpkCGIAh2WNtA0Hg/K
ThPzqdREVLq6IbQZc3pHZZUcRnE0kWg4X3IORhVPzbr6hHmlPtgTGmM9aVX+2buk
yEhJKQx4T84zp6lraH+Eh07q631+ZDrgh700/b7t5hCky+N6lT9lY7jGs+rN6O/Q
Crx91DGU6ilfFR3Me3a8wDs6etoH2ovXTp79W/MOGRSh2wjH5qqcgYJTmy6D7E8p
/4sztnWED2brRCsFiQsq6DCP/ZKjd9ybQm3HLHdxXH7yBCOPLO+cwRCBzmnAv0jA
c+9ovrGXfIlXhf62el2RzDDKqWvehVAfFNIWv//zgoyepu5GjAemIhxWvPkl91F8
7GPERNiZsywc0hQsvZkslsq+BTRaMKq+YON5Oyx+iDRiPp8zlN8iGKSy0riYoHer
pF7AighYSbtMxEurzkA5H1q7zfJhglgdFqeA9GmoMUwJ/t7Q6Q3oVHu2MLzbFUF8
/3H6oLIa3xWCg+jaxRxxTt6VDIjbJI2LEtjsKLLTJVyZAgMBAAE=
-----END PUBLIC KEY-----'

umask 022
DRY_RUN=0
CONFIG_FALLBACK=false

# ---------- 内置默认配置（契约 §3.1：示例值即默认值） ----------
DEF_ENABLED=true
DEF_WIN_START="23:00"
DEF_WIN_END="08:00"
DEF_INTERVAL=60
DEF_MAX_CHECKS=60
DEF_CPU_EN=true;  DEF_CPU_MAX=10
DEF_LOAD_EN=true; DEF_LOAD_MAX=0.5
DEF_USERS_EN=true; DEF_USERS_MAX=0
DEF_SSH_EN=true;  DEF_SSH_PORTS="8975"
DEF_DISK_EN=true; DEF_DISK_MAX=30
DEF_NET_EN=true;  DEF_NET_MAX=10
DEF_NET_MAX_TX=0
DEF_NET_EXCLUDE="lo docker* br-* veth* ovs*"
DEF_UPTIME_EN=false; DEF_UPTIME_MIN=1800
DEF_SMB_EN=false
DEF_TCP_EN=true;   DEF_TCP_PORTS="8005 5666 5667 443 80"
DEF_DL_EN=false;   DEF_DL_PORTS=""; DEF_DL_MAXCONN=0
DEF_VM_EN=false
DEF_PROC_EN=false; DEF_PROC_NAMES=""
DEF_SCRUB_EN=false
DEF_HOST_EN=false; DEF_HOSTS=""; DEF_HOST_ROUTE_OFFLINE=false
DEF_CAL_EN=false;  DEF_CAL_WEEKDAYS=""; DEF_CAL_DATES=""

NET_SAMPLE_SEC=1   # network 检查两次采样间隔（秒）
CPU_SAMPLE_SEC=1   # CPU 使用率通过 /proc/stat 两次采样差计算
# 单位说明：契约 v0.5 §4.5 已明确速率为 KiB/s，与字段名 kbps(kilo-bytes/s) 语义一致，
# 即 rate = (sum2-sum1)/NET_SAMPLE_SEC/1024；max_tx_kbps=0 时不启用 TX 判定。

# ================================================================
# 基础工具
# ================================================================

now_iso() {
    # 本地时区 ISO 8601 带偏移，如 2026-08-11T23:30:01+08:00
    local ts
    ts=$(date +%Y-%m-%dT%H:%M:%S%:z 2>/dev/null) || \
        ts=$(date +%Y-%m-%dT%H:%M:%S%z | sed 's/\([+-][0-9][0-9]\)\([0-9][0-9]\)$/\1:\2/')
    printf '%s' "$ts"
}

log_raw() {
    # 日志：§3.4 [YYYY-MM-DD HH:MM:SS] <消息>，按月滚动，append
    local line log_file marker
    line="[$(date '+%Y-%m-%d %H:%M:%S')] $*"
    if [ "$DRY_RUN" = "1" ] || [ -z "$EXEC_DIR" ]; then
        printf '%s\n' "$line" >&2
    else
        log_file="$EXEC_DIR/$(date '+%Y-%m').log"
        if [ -n "$LOG_SESSION_ID" ] && [ "$LOG_SESSION_STARTED" = 0 ]; then
            marker="=== 触发执行（v${SCRIPT_VERSION}，run=${LOG_SESSION_ID}）==="
            # 字段解析可在子 shell 中告警，检查文件避免同次触发重复分组。
            if ! grep -Fq -- "$marker" "$log_file" 2>/dev/null; then
                printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$marker" >> "$log_file"
            fi
            LOG_SESSION_STARTED=1
        fi
        printf '%s\n' "$line" >> "$log_file" 2>/dev/null \
            || printf '%s\n' "$line" >&2
    fi
}

log_info() { log_raw "$*"; }
log_warn() { log_raw "[event=warning] 警告: $*"; }

init_data_paths() {
    local resolved
    if [ -z "$DATA_DIR" ] || [[ "$DATA_DIR" != /* ]] || [ ! -d "$DATA_DIR" ]; then
        printf 'FNOS_SHUTDOWN_DATA_DIR 未配置或不是已存在的绝对目录；请在应用部署页重新执行一键部署命令\n' >&2
        return 1
    fi
    resolved=$(cd -- "$DATA_DIR" 2>/dev/null && pwd -P) || resolved=""
    if [ -z "$resolved" ] || [ "$resolved" = "/" ]; then
        printf 'FNOS_SHUTDOWN_DATA_DIR 不得指向根目录；请在应用部署页重新执行一键部署命令\n' >&2
        return 1
    fi
    DATA_DIR="$resolved"
    EXEC_DIR="$DATA_DIR/executor"
    CONFIG_FILE="$DATA_DIR/config.json"
    SKIP_FILE="$DATA_DIR/skip.json"
    STATUS_FILE="$EXEC_DIR/status.json"
}

is_int() { case "$1" in ''|*[!0-9]*) return 1 ;; *) return 0 ;; esac; }

is_num() { # 非负小数
    case "$1" in ''|*[!0-9.]*) return 1 ;; esac
    awk -v v="$1" 'BEGIN{ exit !(v ~ /^[0-9]+(\.[0-9]+)?$/) }'
}

in_range() { awk -v v="$1" -v lo="$2" -v hi="$3" 'BEGIN{ exit !(v>=lo && v<=hi) }'; }
num_le()   { awk -v a="$1" -v b="$2" 'BEGIN{ exit !(a<=b) }'; }
num_lt()   { awk -v a="$1" -v b="$2" 'BEGIN{ exit !(a<b) }'; }

is_hhmm() { printf '%s' "$1" | grep -qE '^([01][0-9]|2[0-3]):[0-5][0-9]$'; }

hhmm_to_min() { # "HH:MM" -> 0..1439
    local h=${1%%:*} m=${1##*:}
    printf '%s' "$(( 10#$h * 60 + 10#$m ))"
}

# ================================================================
# 白名单 JSON 字段提取（契约 §2 硬边界 5：禁止 source/eval，仅 grep/sed 正则）
# 输入一律为「已拍平」（换行替换为空格）的 JSON 文本
# ================================================================

has_key() { # $1=json文本 $2=键名
    printf '%s' "$1" | grep -q "\"$2\"[[:space:]]*:"
}

json_raw() { # $1=json文本 $2=键名 -> 首个标量值（字符串去引号）；不存在则空
    printf '%s\n' "$1" \
        | grep -o -m1 "\"$2\"[[:space:]]*:[[:space:]]*\(\"[^\"]*\"\|[-0-9a-zA-Z.+]\+\)" \
        | sed -n '1p' \
        | sed 's/^"[^"]*"[[:space:]]*:[[:space:]]*//; s/^"//; s/"$//'
}

json_section() { # $1=json文本 $2=键名 -> 扁平对象 {…} 的内部文本（检查项对象无嵌套）
    printf '%s\n' "$1" \
        | grep -o -m1 "\"$2\"[[:space:]]*:[[:space:]]*{[^{}]*}" \
        | sed 's/^"[^"]*"[[:space:]]*:[[:space:]]*{//; s/}[[:space:]]*$//'
}

json_array() { # $1=json文本 $2=键名 -> 数组 […] 的内部文本
    printf '%s\n' "$1" \
        | grep -o -m1 "\"$2\"[[:space:]]*:[[:space:]]*\[[^]]*\]" \
        | sed 's/^"[^"]*"[[:space:]]*:[[:space:]]*\[//; s/\][[:space:]]*$//'
}

# 字段级取值：缺失 -> 默认（静默）；非法 -> 默认 + 警告（§3.1 读取规则）
fld_bool() { # $1=scope $2=key $3=default
    local v
    if has_key "$1" "$2"; then
        v=$(json_raw "$1" "$2")
        case "$v" in
            true|false) printf '%s' "$v"; return 0 ;;
            *) log_warn "config 字段 $2 非法（'$v'），回退默认 $3" ;;
        esac
    fi
    printf '%s' "$3"
}

fld_int() { # $1=scope $2=key $3=default $4=lo $5=hi
    local v
    if has_key "$1" "$2"; then
        v=$(json_raw "$1" "$2")
        if is_int "$v" && [ "$v" -ge "$4" ] && [ "$v" -le "$5" ]; then
            printf '%s' "$v"; return 0
        fi
        log_warn "config 字段 $2 非法（'$v'，合法范围 $4-$5），回退默认 $3"
    fi
    printf '%s' "$3"
}

fld_num() { # $1=scope $2=key $3=default $4=lo $5=hi（浮点）
    local v
    if has_key "$1" "$2"; then
        v=$(json_raw "$1" "$2")
        if is_num "$v" && in_range "$v" "$4" "$5"; then
            printf '%s' "$v"; return 0
        fi
        log_warn "config 字段 $2 非法（'$v'，合法范围 $4-$5），回退默认 $3"
    fi
    printf '%s' "$3"
}

fld_intlist() { # $1=scope $2=key $3=default（空格分隔整数，可空串表空数组）$4=下界 $5=上界
    local arr parsed
    if ! has_key "$1" "$2"; then
        printf '%s' "$3"; return 0
    fi
    if ! printf '%s' "$1" | grep -q "\"$2\"[[:space:]]*:[[:space:]]*\["; then
        log_warn "config 字段 $2 非法（非数组），回退默认 [$3]"
        printf '%s' "$3"; return 0
    fi
    arr=$(json_array "$1" "$2")
    if parsed=$(parse_intlist "$arr" "$4" "$5"); then
        printf '%s' "$parsed"
    else
        log_warn "config 字段 $2 非法（合法范围 $4-$5），回退默认 [$3]"
        printf '%s' "$3"
    fi
}

parse_intlist() { # $1=数组内部文本 $2=下界 $3=上界 -> 空格分隔整数；任一非法返回 1
    local inner tok out=""
    inner=$(printf '%s' "$1" | sed 's/[[:space:]]//g')
    [ -z "$inner" ] && { printf '%s' ""; return 0; }  # 契约允许空数组
    local oldifs=$IFS
    IFS=','
    for tok in $inner; do
        IFS=$oldifs
        if ! is_int "$tok" || [ "$tok" -lt "$2" ] || [ "$tok" -gt "$3" ]; then
            return 1
        fi
        out="$out $tok"
    done
    IFS=$oldifs
    printf '%s' "${out# }"
}

fld_strlist() { # $1=scope $2=key $3=default（空格分隔字符串，可空串表空数组）$4=单项合法正则
    local arr parsed
    if ! has_key "$1" "$2"; then
        printf '%s' "$3"; return 0
    fi
    if ! printf '%s' "$1" | grep -q "\"$2\"[[:space:]]*:[[:space:]]*\["; then
        log_warn "config 字段 $2 非法（非数组），回退默认 [$3]"
        printf '%s' "$3"; return 0
    fi
    arr=$(json_array "$1" "$2")
    if parsed=$(parse_strlist "$arr" "$4"); then
        printf '%s' "$parsed"
    else
        log_warn "config 字段 $2 非法，回退默认 [$3]"
        printf '%s' "$3"
    fi
}

parse_strlist() { # $1=数组内部文本 $2=单项合法正则（不含首尾锚点）-> 空格分隔；任一非法返回 1
    local toks t out=""
    toks=$(printf '%s' "$1" | grep -o '"[^"]*"' | sed 's/^"//; s/"$//')
    if [ -z "$toks" ]; then
        # 空数组合法；非空却提取不到字符串 -> 非法
        [ -z "$(printf '%s' "$1" | sed 's/[[:space:]]//g')" ] && return 0
        return 1
    fi
    for t in $toks; do
        printf '%s' "$t" | grep -qE "^($2)\$" || return 1
        out="$out $t"
    done
    printf '%s' "${out# }"
}

parse_schedule_intervals() { # $1=数组内部文本 -> 空格分隔 HH:MM-HH:MM；任一非法返回 1
    local toks t out="" s e
    toks=$(printf '%s' "$1" | grep -o '"[^"]*"' | sed 's/^"//; s/"$//')
    if [ -z "$toks" ]; then
        [ -z "$(printf '%s' "$1" | sed 's/[[:space:]]//g')" ] && return 0
        return 1
    fi
    for t in $toks; do
        s=${t%%-*}; e=${t#*-}
        { is_hhmm "$s" && is_hhmm "$e" && [ "$s" != "$e" ]; } || return 1
        out="$out $t"
    done
    printf '%s' "${out# }"
}

parse_excludes() { # $1=数组内部文本 -> 空格分隔 glob；任一非法返回 1
    local toks t out=""
    toks=$(printf '%s' "$1" | grep -o '"[^"]*"' | sed 's/^"//; s/"$//')
    if [ -z "$toks" ]; then
        # 空数组合法；非空却提取不到字符串 -> 非法
        [ -z "$(printf '%s' "$1" | sed 's/[[:space:]]//g')" ] && return 0
        return 1
    fi
    for t in $toks; do
        printf '%s' "$t" | grep -qE '^[a-zA-Z0-9_*?-]{1,32}$' || return 1
        out="$out $t"
    done
    printf '%s' "${out# }"
}

# ================================================================
# 配置读取（入口一次 + 监控循环每轮重读，§3.1）
# ================================================================

read_config() {
    # 先全部置内置默认
    CFG_ENABLED=$DEF_ENABLED
    CFG_WIN_START_STR=$DEF_WIN_START; CFG_WIN_END_STR=$DEF_WIN_END
    CFG_INTERVAL=$DEF_INTERVAL;       CFG_MAX_CHECKS=$DEF_MAX_CHECKS
    CFG_CPU_EN=$DEF_CPU_EN;           CFG_CPU_MAX=$DEF_CPU_MAX
    CFG_LOAD_EN=$DEF_LOAD_EN;         CFG_LOAD_MAX=$DEF_LOAD_MAX
    CFG_USERS_EN=$DEF_USERS_EN;       CFG_USERS_MAX=$DEF_USERS_MAX
    CFG_SSH_EN=$DEF_SSH_EN;           CFG_SSH_PORTS=$DEF_SSH_PORTS
    CFG_DISK_EN=$DEF_DISK_EN;         CFG_DISK_MAX=$DEF_DISK_MAX
    CFG_NET_EN=$DEF_NET_EN;           CFG_NET_MAX=$DEF_NET_MAX
    CFG_NET_MAX_TX=$DEF_NET_MAX_TX
    CFG_NET_EXCLUDE=$DEF_NET_EXCLUDE
    CFG_UPTIME_EN=$DEF_UPTIME_EN;     CFG_UPTIME_MIN=$DEF_UPTIME_MIN
    CFG_SMB_EN=$DEF_SMB_EN
    CFG_TCP_EN=$DEF_TCP_EN;           CFG_TCP_PORTS=$DEF_TCP_PORTS
    CFG_DL_EN=$DEF_DL_EN;             CFG_DL_PORTS=$DEF_DL_PORTS
    CFG_DL_MAXCONN=$DEF_DL_MAXCONN
    CFG_VM_EN=$DEF_VM_EN
    CFG_PROC_EN=$DEF_PROC_EN;         CFG_PROC_NAMES=$DEF_PROC_NAMES
    CFG_SCRUB_EN=$DEF_SCRUB_EN
    CFG_HOST_EN=$DEF_HOST_EN;         CFG_HOSTS=$DEF_HOSTS
    CFG_HOST_ROUTE_OFFLINE=$DEF_HOST_ROUTE_OFFLINE
    CFG_CAL_EN=$DEF_CAL_EN;           CFG_CAL_WEEKDAYS=$DEF_CAL_WEEKDAYS
    CFG_CAL_DATES=$DEF_CAL_DATES
    CFG_SCHED_FROM_CONFIG=0
    SCHED_D0=""; SCHED_D1=""; SCHED_D2=""; SCHED_D3=""; SCHED_D4=""; SCHED_D5=""; SCHED_D6=""
    SCHED_SKIP_DATES=""
    CONFIG_FALLBACK=false

    local flat trim g checks sec arr parsed d ok iv checks_off

    if [ ! -e "$CONFIG_FILE" ]; then
        CONFIG_FALLBACK=true
        log_warn "config.json 缺失，全部使用内置默认值"
        finalize_window; return 0
    fi
    if ! flat=$(cat "$CONFIG_FILE" 2>/dev/null); then
        # §6：读 config 权限错误 -> 视为缺失（兜底）
        CONFIG_FALLBACK=true
        log_warn "config.json 读取失败（权限？），全部使用内置默认值"
        finalize_window; return 0
    fi
    flat=${flat//$'\n'/ }
    trim=$(printf '%s' "$flat" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
    case "$trim" in
        "{"*"}") : ;;
        *)
            CONFIG_FALLBACK=true
            log_warn "config.json 损坏（非完整 JSON 对象），全部使用内置默认值"
            finalize_window; return 0 ;;
    esac

    # checks 段之前为全局区（schema 顺序固定，计划原文可在 checks 之后）。
    # 用「顶层 checks 对象以 cpu 开头」定位，避免备注等自由文本中的 "checks" 误分割；
    # 手工配置缺少 cpu 时回退旧的首次出现切分。
    checks_off=$(printf '%s' "$flat" | grep -bo -m1 '"checks"[[:space:]]*:[[:space:]]*{[[:space:]]*"cpu"' | cut -d: -f1)
    if [ -n "$checks_off" ]; then
        g=$(printf '%s' "$flat" | head -c "$checks_off")
        checks=$(printf '%s' "$flat" | tail -c +$((checks_off + 1)))
    else
        g=${flat%%\"checks\"*}
        checks=${flat#"$g"}
    fi

    CFG_ENABLED=$(fld_bool "$g" enabled "$DEF_ENABLED")
    CFG_INTERVAL=$(fld_int "$g" check_interval_sec "$DEF_INTERVAL" 10 3600)
    CFG_MAX_CHECKS=$(fld_int "$g" max_checks "$DEF_MAX_CHECKS" 1 720)

    if has_key "$g" window; then
        sec=$(json_section "$g" window)
        local ws we
        ws=$(json_raw "$sec" start)
        we=$(json_raw "$sec" end)
        # §4.4：start==end 为配置非法，回退默认
        if is_hhmm "$ws" && is_hhmm "$we" && [ "$ws" != "$we" ]; then
            CFG_WIN_START_STR=$ws; CFG_WIN_END_STR=$we
        else
            log_warn "config 字段 window 非法（start='$ws' end='$we'），回退默认 $DEF_WIN_START-$DEF_WIN_END"
        fi
    fi

    # v2 排期：应用已把启用计划展开为「星期 -> HH:MM-HH:MM 列表」与全局例外日期。
    if has_key "$g" schedule_days; then
        sec=$(json_section "$g" schedule_days)
        if [ -n "$sec" ]; then
            ok=1
            for d in 0 1 2 3 4 5 6; do
                if has_key "$sec" "$d"; then
                    arr=$(json_array "$sec" "$d")
                    if ! parsed=$(parse_schedule_intervals "$arr"); then ok=0; break; fi
                    printf -v "SCHED_D$d" '%s' "$parsed"
                else
                    printf -v "SCHED_D$d" ''
                fi
            done
            if [ "$ok" = 1 ]; then
                CFG_SCHED_FROM_CONFIG=1
                if has_key "$g" schedule_skip_dates; then
                    arr=$(json_array "$g" schedule_skip_dates)
                    if ! SCHED_SKIP_DATES=$(parse_strlist "$arr" '(0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])|(0[469]|11)-(0[1-9]|[12][0-9]|30)|02-(0[1-9]|1[0-9]|2[0-9])'); then
                        log_warn "config 字段 schedule_skip_dates 非法，忽略例外日期"
                        SCHED_SKIP_DATES=""
                    fi
                else
                    SCHED_SKIP_DATES=""
                fi
            else
                log_warn "config 字段 schedule_days 非法，回退 window/calendar 兼容判定"
            fi
        else
            log_warn "config 字段 schedule_days 结构非法，回退 window/calendar 兼容判定"
        fi
    fi

    # 逐检查项：缺失 -> 默认；结构非法 -> 该项默认 + 警告；未知检查项名天然忽略
    if has_key "$checks" cpu; then
        sec=$(json_section "$checks" cpu)
        if [ -n "$sec" ]; then
            CFG_CPU_EN=$(fld_bool "$sec" enabled "$CFG_CPU_EN")
            CFG_CPU_MAX=$(fld_num "$sec" max_percent "$CFG_CPU_MAX" 0 100)
        else log_warn "checks.cpu 结构非法，该项使用默认配置"; fi
    fi
    if has_key "$checks" load; then
        sec=$(json_section "$checks" load)
        if [ -n "$sec" ]; then
            CFG_LOAD_EN=$(fld_bool "$sec" enabled "$CFG_LOAD_EN")
            CFG_LOAD_MAX=$(fld_num "$sec" max_per_core "$CFG_LOAD_MAX" 0 64)
        else log_warn "checks.load 结构非法，该项使用默认配置"; fi
    fi
    if has_key "$checks" users; then
        sec=$(json_section "$checks" users)
        if [ -n "$sec" ]; then
            CFG_USERS_EN=$(fld_bool "$sec" enabled "$CFG_USERS_EN")
            CFG_USERS_MAX=$(fld_int "$sec" max_active "$CFG_USERS_MAX" 0 100)
        else log_warn "checks.users 结构非法，该项使用默认配置"; fi
    fi
    if has_key "$checks" ssh; then
        sec=$(json_section "$checks" ssh)
        if [ -n "$sec" ]; then
            CFG_SSH_EN=$(fld_bool "$sec" enabled "$CFG_SSH_EN")
            CFG_SSH_PORTS=$(fld_intlist "$sec" ports "$CFG_SSH_PORTS" 1 65535)
        else log_warn "checks.ssh 结构非法，该项使用默认配置"; fi
    fi
    if has_key "$checks" disk_io; then
        sec=$(json_section "$checks" disk_io)
        if [ -n "$sec" ]; then
            CFG_DISK_EN=$(fld_bool "$sec" enabled "$CFG_DISK_EN")
            CFG_DISK_MAX=$(fld_int "$sec" max_iowait_percent "$CFG_DISK_MAX" 0 100)
        else log_warn "checks.disk_io 结构非法，该项使用默认配置"; fi
    fi
    if has_key "$checks" network; then
        sec=$(json_section "$checks" network)
        if [ -n "$sec" ]; then
            CFG_NET_EN=$(fld_bool "$sec" enabled "$CFG_NET_EN")
            CFG_NET_MAX=$(fld_int "$sec" max_rx_kbps "$CFG_NET_MAX" 0 1048576)
            CFG_NET_MAX_TX=$(fld_int "$sec" max_tx_kbps "$CFG_NET_MAX_TX" 0 1048576)
            if has_key "$sec" exclude_interfaces; then
                arr=$(json_array "$sec" exclude_interfaces)
                if parsed=$(parse_excludes "$arr"); then
                    CFG_NET_EXCLUDE=$parsed
                else
                    log_warn "config 字段 network.exclude_interfaces 非法，回退默认"
                fi
            fi
        else log_warn "checks.network 结构非法，该项使用默认配置"; fi
    fi
    if has_key "$checks" min_uptime; then
        sec=$(json_section "$checks" min_uptime)
        if [ -n "$sec" ]; then
            CFG_UPTIME_EN=$(fld_bool "$sec" enabled "$CFG_UPTIME_EN")
            CFG_UPTIME_MIN=$(fld_int "$sec" min_sec "$CFG_UPTIME_MIN" 0 86400)
        else log_warn "checks.min_uptime 结构非法，该项使用默认配置"; fi
    fi
    if has_key "$checks" smb_sessions; then
        sec=$(json_section "$checks" smb_sessions)
        if [ -n "$sec" ]; then
            CFG_SMB_EN=$(fld_bool "$sec" enabled "$CFG_SMB_EN")
        else log_warn "checks.smb_sessions 结构非法，该项使用默认配置"; fi
    fi
    if has_key "$checks" tcp_sessions; then
        sec=$(json_section "$checks" tcp_sessions)
        if [ -n "$sec" ]; then
            CFG_TCP_EN=$(fld_bool "$sec" enabled "$CFG_TCP_EN")
            CFG_TCP_PORTS=$(fld_intlist "$sec" ports "$CFG_TCP_PORTS" 1 65535)
        else log_warn "checks.tcp_sessions 结构非法，该项使用默认配置"; fi
    fi
    if has_key "$checks" download_active; then
        sec=$(json_section "$checks" download_active)
        if [ -n "$sec" ]; then
            CFG_DL_EN=$(fld_bool "$sec" enabled "$CFG_DL_EN")
            CFG_DL_MAXCONN=$(fld_int "$sec" max_connections "$CFG_DL_MAXCONN" 0 65535)
            CFG_DL_PORTS=$(fld_intlist "$sec" ports "$CFG_DL_PORTS" 1 65535)
        else log_warn "checks.download_active 结构非法，该项使用默认配置"; fi
    fi
    if has_key "$checks" vm_running; then
        sec=$(json_section "$checks" vm_running)
        if [ -n "$sec" ]; then
            CFG_VM_EN=$(fld_bool "$sec" enabled "$CFG_VM_EN")
        else log_warn "checks.vm_running 结构非法，该项使用默认配置"; fi
    fi
    if has_key "$checks" process_running; then
        sec=$(json_section "$checks" process_running)
        if [ -n "$sec" ]; then
            CFG_PROC_EN=$(fld_bool "$sec" enabled "$CFG_PROC_EN")
            CFG_PROC_NAMES=$(fld_strlist "$sec" names "$CFG_PROC_NAMES" '[a-zA-Z0-9_.+-]{1,64}')
        else log_warn "checks.process_running 结构非法，该项使用默认配置"; fi
    fi
    if has_key "$checks" disk_scrub; then
        sec=$(json_section "$checks" disk_scrub)
        if [ -n "$sec" ]; then
            CFG_SCRUB_EN=$(fld_bool "$sec" enabled "$CFG_SCRUB_EN")
        else log_warn "checks.disk_scrub 结构非法，该项使用默认配置"; fi
    fi
    if has_key "$checks" host_online; then
        sec=$(json_section "$checks" host_online)
        if [ -n "$sec" ]; then
            CFG_HOST_EN=$(fld_bool "$sec" enabled "$CFG_HOST_EN")
            CFG_HOSTS=$(fld_strlist "$sec" hosts "$CFG_HOSTS" '[a-zA-Z0-9.-]{1,64}')
            CFG_HOST_ROUTE_OFFLINE=$(fld_bool "$sec" route_unreachable_as_offline "$CFG_HOST_ROUTE_OFFLINE")
        else log_warn "checks.host_online 结构非法，该项使用默认配置"; fi
    fi
    if has_key "$checks" calendar_rules; then
        sec=$(json_section "$checks" calendar_rules)
        if [ -n "$sec" ]; then
            CFG_CAL_EN=$(fld_bool "$sec" enabled "$CFG_CAL_EN")
            CFG_CAL_WEEKDAYS=$(fld_intlist "$sec" skip_weekdays "$CFG_CAL_WEEKDAYS" 0 6)
            CFG_CAL_DATES=$(fld_strlist "$sec" skip_dates "$CFG_CAL_DATES" '((0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])|(0[469]|11)-(0[1-9]|[12][0-9]|30)|02-(0[1-9]|1[0-9]|2[0-9]))')
        else log_warn "checks.calendar_rules 结构非法，该项使用默认配置"; fi
    fi

    finalize_window
}

finalize_window() {
    # 旧配置（window + calendar_rules）在内存中归一化为逐日区间，行为与旧版逐分钟一致。
    if [ "$CFG_SCHED_FROM_CONFIG" != 1 ]; then
        local d skip=" " 
        if [ "$CFG_CAL_EN" = true ]; then skip=" $CFG_CAL_WEEKDAYS "; fi
        for d in 0 1 2 3 4 5 6; do
            case "$skip" in
                *" $d "*) printf -v "SCHED_D$d" '' ;;
                *) printf -v "SCHED_D$d" '%s' "$CFG_WIN_START_STR-$CFG_WIN_END_STR" ;;
            esac
        done
        if [ "$CFG_CAL_EN" = true ]; then SCHED_SKIP_DATES=$CFG_CAL_DATES; else SCHED_SKIP_DATES=""; fi
    fi
}

# ================================================================
# skip.json（§3.2）：不存在/过期 -> 无跳过；解析失败 -> 视为跳过（fail-safe）
# ================================================================

skip_active() {
    [ -e "$SKIP_FILE" ] || return 1
    local flat s epoch now
    if ! flat=$(cat "$SKIP_FILE" 2>/dev/null); then
        log_warn "skip.json 读取失败，fail-safe 视为跳过生效"
        return 0
    fi
    flat=${flat//$'\n'/ }
    s=$(json_raw "$flat" skip_until)
    if ! printf '%s' "$s" | grep -qE '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(Z|[+-][0-9]{2}:[0-9]{2})$'; then
        log_warn "skip.json 解析失败（skip_until='$s'），fail-safe 视为跳过生效"
        return 0
    fi
    if ! epoch=$(date -d "$s" +%s 2>/dev/null); then
        log_warn "skip.json 时间无法解析（skip_until='$s'），fail-safe 视为跳过生效"
        return 0
    fi
    now=$(date +%s)
    if [ "$now" -lt "$epoch" ]; then
        return 0
    fi
    return 1
}

# ================================================================
# 窗口判定（§4.4）：分钟粒度、左闭右开、跨零点
# ================================================================

in_window() {
    local cur w d list iv s e sm em skip
    cur=$(( 10#$(date +%H) * 60 + 10#$(date +%M) ))
    d=$(date +%m-%d)
    # 例外日期按“当前日期”判定（与旧版 calendar_rules 逐分钟一致）。
    for skip in $SCHED_SKIP_DATES; do
        [ "$skip" = "$d" ] && return 1
    done
    w=$(date +%w)
    case "$w" in
        0) list=$SCHED_D0 ;;
        1) list=$SCHED_D1 ;;
        2) list=$SCHED_D2 ;;
        3) list=$SCHED_D3 ;;
        4) list=$SCHED_D4 ;;
        5) list=$SCHED_D5 ;;
        6) list=$SCHED_D6 ;;
        *) return 1 ;;
    esac
    [ -z "$list" ] && return 1
    for iv in $list; do
        s=${iv%%-*}; e=${iv#*-}
        sm=$(hhmm_to_min "$s"); em=$(hhmm_to_min "$e")
        if [ "$sm" -lt "$em" ]; then
            [ "$cur" -ge "$sm" ] && [ "$cur" -lt "$em" ] && return 0
        else
            { [ "$cur" -ge "$sm" ] || [ "$cur" -lt "$em" ]; } && return 0
        fi
    done
    return 1
}

# ================================================================
# status.json（§3.3）：原子写（同目录 .tmp + fsync + rename），644
# ================================================================

write_status() { # $1=last_action $2=monitoring(true/false)
    local action=$1 monitoring=${2:-false} tmp
    tmp="$STATUS_FILE.tmp"
    if ! {
        printf '{\n'
        printf '  "script_version": "%s",\n' "$SCRIPT_VERSION"
        printf '  "last_trigger": "%s",\n' "$(now_iso)"
        printf '  "last_action": "%s",\n' "$action"
        printf '  "config_fallback": %s,\n' "$CONFIG_FALLBACK"
        printf '  "monitoring": %s\n' "$monitoring"
        printf '}\n'
    } > "$tmp" 2>/dev/null; then
        # §6：写 status 失败 -> 记 stderr，不阻塞主流程
        printf '写入 status.json 失败（%s），继续主流程\n' "$tmp" >&2
        rm -f "$tmp" 2>/dev/null
        return 1
    fi
    chmod 644 "$tmp" 2>/dev/null
    sync -f "$tmp" 2>/dev/null || sync "$tmp" 2>/dev/null || sync
    if ! mv -f "$tmp" "$STATUS_FILE" 2>/dev/null; then
        printf 'rename status.json 失败，继续主流程\n' >&2
        rm -f "$tmp" 2>/dev/null
        return 1
    fi
    sync -f "$STATUS_FILE" 2>/dev/null || sync
    return 0
}

prev_action() { # 入口首次写状态时保留上次结局；无法辨认则空
    [ -r "$STATUS_FILE" ] || return 0
    local flat a
    flat=$(cat "$STATUS_FILE" 2>/dev/null) || return 0
    flat=${flat//$'\n'/ }
    a=$(json_raw "$flat" last_action)
    case "$a" in
        disabled|skipped|out_of_window|monitoring|window_end|max_rounds_reached|poweroff|poweroff_failed|wake_failed)
            printf '%s' "$a" ;;
    esac
}

# ================================================================
# 检查项（§4.5：v1 六项 + v2 九项）
# 约定：函数返回 0=通过；非 0 时 R_STATUS=BUSY（实测超阈值）或 FAIL（无法测量，fail-safe 不通过）
# R_DETAIL 为实测值描述，供 dry-run 与日志使用
# ================================================================

check_enabled() {
    case "$1" in
        cpu)     [ "$CFG_CPU_EN" = true ] ;;
        load)    [ "$CFG_LOAD_EN" = true ] ;;
        users)   [ "$CFG_USERS_EN" = true ] ;;
        ssh)     [ "$CFG_SSH_EN" = true ] ;;
        disk_io) [ "$CFG_DISK_EN" = true ] ;;
        network) [ "$CFG_NET_EN" = true ] ;;
        min_uptime)      [ "$CFG_UPTIME_EN" = true ] ;;
        smb_sessions)    [ "$CFG_SMB_EN" = true ] ;;
        tcp_sessions)    [ "$CFG_TCP_EN" = true ] ;;
        download_active) [ "$CFG_DL_EN" = true ] ;;
        vm_running)      [ "$CFG_VM_EN" = true ] ;;
        process_running) [ "$CFG_PROC_EN" = true ] ;;
        disk_scrub)      [ "$CFG_SCRUB_EN" = true ] ;;
        host_online)     [ "$CFG_HOST_EN" = true ] ;;
        *) return 1 ;;
    esac
}

get_cores() {
    local c
    c=$(nproc 2>/dev/null)
    is_int "$c" && [ "$c" -ge 1 ] || c=1
    printf '%s' "$c"
}

read_cpu_counters() {
    local label user nice system idle iowait irq softirq steal guest guest_nice total idle_all value
    read -r label user nice system idle iowait irq softirq steal guest guest_nice < /proc/stat || return 1
    [ "$label" = cpu ] || return 1
    for value in "$user" "$nice" "$system" "$idle" "$iowait" "$irq" "$softirq" "$steal"; do
        is_int "$value" || return 1
    done
    # guest/guest_nice 已包含在 user/nice 中，不重复计入总时间。
    total=$(( user + nice + system + idle + iowait + irq + softirq + steal ))
    idle_all=$(( idle + iowait ))
    printf '%s %s' "$total" "$idle_all"
}

check_cpu() {
    local first second total1 idle1 total2 idle2 delta_total delta_idle pct
    first=$(read_cpu_counters) || {
        R_STATUS=FAIL; R_DETAIL="无法读取 /proc/stat CPU 计数"; return 1
    }
    sleep "$CPU_SAMPLE_SEC"
    second=$(read_cpu_counters) || {
        R_STATUS=FAIL; R_DETAIL="无法读取 /proc/stat CPU 计数"; return 1
    }
    set -- $first
    total1=$1; idle1=$2
    set -- $second
    total2=$1; idle2=$2
    delta_total=$(( total2 - total1 ))
    delta_idle=$(( idle2 - idle1 ))
    if [ "$delta_total" -le 0 ] || [ "$delta_idle" -lt 0 ]; then
        R_STATUS=FAIL; R_DETAIL="/proc/stat CPU 采样差无效"; return 1
    fi
    pct=$(awk -v total="$delta_total" -v idle="$delta_idle" 'BEGIN{printf "%.1f", (total-idle)/total*100}')
    R_DETAIL="cpu=${pct}%（阈值 max_percent<=$CFG_CPU_MAX，/proc/stat 采样${CPU_SAMPLE_SEC}s）"
    if num_le "$pct" "$CFG_CPU_MAX"; then return 0; fi
    R_STATUS=BUSY; return 1
}

check_load() {
    local cores l1 l5 limit
    cores=$(get_cores)
    l1=$(awk '{print $1; exit}' /proc/loadavg 2>/dev/null)
    l5=$(awk '{print $2; exit}' /proc/loadavg 2>/dev/null)
    if [ -z "$l1" ] || [ -z "$l5" ]; then
        R_STATUS=FAIL; R_DETAIL="无法读取 /proc/loadavg"; return 1
    fi
    limit=$(awk -v c="$cores" -v m="$CFG_LOAD_MAX" 'BEGIN{printf "%.2f", c*m}')
    R_DETAIL="load1=$l1 load5=$l5 上限=${limit}（核数${cores}x max_per_core=$CFG_LOAD_MAX，需双双严格小于）"
    if num_lt "$l1" "$limit" && num_lt "$l5" "$limit"; then return 0; fi
    R_STATUS=BUSY; return 1
}

check_users() {
    local n
    n=$(who 2>/dev/null | awk '$1!="root"{n++} END{print n+0}')
    R_DETAIL="非 root 活跃会话=$n（阈值 max_active<=$CFG_USERS_MAX）"
    if [ "$n" -le "$CFG_USERS_MAX" ]; then return 0; fi
    R_STATUS=BUSY; return 1
}

detect_sshd_ports() { # ssh.ports 空数组语义（§3.1）：解析 sshd_config Port 指令，探测失败回退 22
    local main=/etc/ssh/sshd_config files="" g f ports="" p
    [ -r "$main" ] && files=$main
    if [ -n "$files" ]; then
        # Include 指令（如 /etc/ssh/sshd_config.d/*.conf）：展开可读文件一并解析
        for g in $(sed -n 's/^[[:space:]]*[Ii][Nn][Cc][Ll][Uu][Dd][Ee][[:space:]]\+\([^#[:space:]]\+\).*$/\1/p' "$main" 2>/dev/null); do
            for f in $g; do
                [ -r "$f" ] && files="$files $f"
            done
        done
    fi
    for f in $files; do
        for p in $(sed -n 's/^[[:space:]]*[Pp][Oo][Rr][Tt][[:space:]]\+\([0-9][0-9]*\)[[:space:]]*.*$/\1/p' "$f" 2>/dev/null); do
            if [ "$p" -ge 1 ] && [ "$p" -le 65535 ]; then
                ports="$ports $p"
            fi
        done
    done
    # 去重排序；一个都探测不到回退 22
    if [ -n "${ports# }" ]; then
        ports=$(printf '%s\n' $ports | sort -un | tr '\n' ' ')
        ports=${ports% }
    fi
    if [ -z "$ports" ]; then
        log_warn "sshd 端口自动检测失败（无有效 Port 指令），回退默认端口 22"
        ports=22
    fi
    printf '%s' "$ports"
}

# ssh 与 tcp_sessions 共用实现（§4.5）：ss -tnH 逐端口统计 ESTABLISHED，全 0 通过
check_estab_ports() { # $1=空格分隔端口列表
    local out p cnt detail="" busy=0
    if ! command -v ss >/dev/null 2>&1; then
        R_STATUS=FAIL; R_DETAIL="ss 命令不可用"; return 1
    fi
    if ! out=$(ss -tnH 2>/dev/null); then
        R_STATUS=FAIL; R_DETAIL="ss -tnH 执行失败"; return 1
    fi
    for p in $1; do
        cnt=$(printf '%s\n' "$out" | awk -v p="$p" \
            '$1 ~ /^ESTAB/ { n=split($4,a,":"); if (a[n]==p) c++ } END{print c+0}')
        detail="$detail 端口$p:ESTABLISHED=$cnt"
        [ "$cnt" -eq 0 ] || busy=1
    done
    R_DETAIL="$detail（全部端口需为 0）"
    [ "$busy" -eq 0 ] && return 0
    R_STATUS=BUSY; return 1
}

check_ssh() {
    local ports=$CFG_SSH_PORTS note="" rc
    if [ -z "$ports" ]; then
        # §3.1：空数组 = 自动检测 sshd 端口
        ports=$(detect_sshd_ports)
        note="；ports 空数组，自动检测 sshd 端口=[$ports]"
    fi
    check_estab_ports "$ports"
    rc=$?
    R_DETAIL="$R_DETAIL$note"
    return "$rc"
}

check_disk_io() {
    local wa
    wa=$(vmstat 1 2 2>/dev/null | awk '
        $1=="r" && $2=="b" { for (i=1;i<=NF;i++) if ($i=="wa") wcol=i }
        NF>2 { last=$0 }
        END { if (wcol && split(last,a," ")) print a[wcol] }')
    if [ -z "$wa" ]; then
        R_STATUS=FAIL; R_DETAIL="vmstat 1 2 无法取得 wa 列"; return 1
    fi
    R_DETAIL="wa=${wa}%（阈值 max_iowait_percent<$CFG_DISK_MAX，vmstat 1 2 末行）"
    if num_lt "$wa" "$CFG_DISK_MAX"; then return 0; fi
    R_STATUS=BUSY; return 1
}

net_byte_sum() { # $1=rx|tx：排除 glob 命中接口后的字节计数总和
    local dir=$1 f base ifn pat total=0 v
    for f in /sys/class/net/*/statistics/"$dir"_bytes; do
        [ -r "$f" ] || continue
        base=${f%/statistics/"$dir"_bytes}
        ifn=${base##*/}
        for pat in $CFG_NET_EXCLUDE; do
            # shellcheck disable=SC2254
            case "$ifn" in $pat) continue 2 ;; esac
        done
        v=$(cat "$f" 2>/dev/null) || continue
        is_int "$v" || continue
        total=$(( total + v ))
    done
    printf '%s' "$total"
}

check_network() {
    local r1 r2 t1 t2 rate rate_tx detail tx_ok
    r1=$(net_byte_sum rx)
    t1=$(net_byte_sum tx)
    sleep "$NET_SAMPLE_SEC"
    r2=$(net_byte_sum rx)
    t2=$(net_byte_sum tx)
    if [ -z "$r1" ] || [ -z "$r2" ] || [ -z "$t1" ] || [ -z "$t2" ]; then
        R_STATUS=FAIL; R_DETAIL="无法读取 /sys/class/net/*/statistics/{rx,tx}_bytes"; return 1
    fi
    rate=$(awk -v d="$(( r2 - r1 ))" -v t="$NET_SAMPLE_SEC" 'BEGIN{printf "%.1f", d/t/1024}')
    detail="rx=${rate}KiB/s（阈值 max_rx_kbps<$CFG_NET_MAX）"
    if [ "$CFG_NET_MAX_TX" -gt 0 ]; then
        # max_tx_kbps>0 时启用 TX 判定（§3.1：0 = 不启用）
        rate_tx=$(awk -v d="$(( t2 - t1 ))" -v t="$NET_SAMPLE_SEC" 'BEGIN{printf "%.1f", d/t/1024}')
        detail="$detail；tx=${rate_tx}KiB/s（阈值 max_tx_kbps<$CFG_NET_MAX_TX）"
        num_lt "$rate_tx" "$CFG_NET_MAX_TX" && tx_ok=1 || tx_ok=0
    else
        tx_ok=1
    fi
    R_DETAIL="$detail（排除接口: ${CFG_NET_EXCLUDE:-无}，采样${NET_SAMPLE_SEC}s）"
    if num_lt "$rate" "$CFG_NET_MAX" && [ "$tx_ok" -eq 1 ]; then return 0; fi
    R_STATUS=BUSY; return 1
}

check_min_uptime() {
    local up
    up=$(awk '{print $1; exit}' /proc/uptime 2>/dev/null)
    if [ -z "$up" ]; then
        R_STATUS=FAIL; R_DETAIL="无法读取 /proc/uptime"; return 1
    fi
    R_DETAIL="uptime=${up}s（阈值 min_sec>=$CFG_UPTIME_MIN）"
    if num_le "$CFG_UPTIME_MIN" "$up"; then return 0; fi
    R_STATUS=BUSY; return 1
}

check_smb_sessions() {
    local out n
    if ! command -v smbstatus >/dev/null 2>&1; then
        R_STATUS=FAIL; R_DETAIL="smbstatus 命令不可用"; return 1
    fi
    if ! out=$(smbstatus --processes 2>/dev/null); then
        R_STATUS=FAIL; R_DETAIL="smbstatus --processes 执行失败（非 root 运行为预期失败）"; return 1
    fi
    # 表体行首字段为数字 PID 即一条活跃会话
    n=$(printf '%s\n' "$out" | awk '$1 ~ /^[0-9]+$/ && NF>=4 {c++} END{print c+0}')
    R_DETAIL="活跃 SMB 会话=$n（需 =0，smbstatus --processes）"
    if [ "$n" -eq 0 ]; then return 0; fi
    R_STATUS=BUSY; return 1
}

check_tcp_sessions() {
    if [ -z "$CFG_TCP_PORTS" ]; then
        R_DETAIL="ports 为空数组，无待检端口，视为通过"
        return 0
    fi
    check_estab_ports "$CFG_TCP_PORTS"
}

check_download_active() {
    local out total
    if [ -z "$CFG_DL_PORTS" ]; then
        R_DETAIL="ports 为空数组，无待检端口，视为通过"
        return 0
    fi
    if ! command -v ss >/dev/null 2>&1; then
        R_STATUS=FAIL; R_DETAIL="ss 命令不可用"; return 1
    fi
    if ! out=$(ss -tanH 2>/dev/null); then
        R_STATUS=FAIL; R_DETAIL="ss -tanH 执行失败"; return 1
    fi
    # 对 ports 统计非 LISTEN 连接总数（按本地端口匹配，覆盖 BT peer 连接）
    total=$(printf '%s\n' "$out" | awk -v ports="$CFG_DL_PORTS" '
        BEGIN { n=split(ports,a," "); for (i=1;i<=n;i++) pset[a[i]]=1 }
        $1 != "LISTEN" { m=split($4,b,":"); if (b[m] in pset) c++ }
        END { print c+0 }')
    R_DETAIL="非LISTEN连接=$total（阈值 max_connections<=$CFG_DL_MAXCONN，端口: $CFG_DL_PORTS，ss -tanH 按本地端口匹配）"
    if [ "$total" -le "$CFG_DL_MAXCONN" ]; then return 0; fi
    R_STATUS=BUSY; return 1
}

check_vm_running() {
    local out n
    if ! command -v virsh >/dev/null 2>&1; then
        R_STATUS=FAIL; R_DETAIL="virsh 命令不可用"; return 1
    fi
    if ! out=$(virsh list --state-running 2>/dev/null); then
        R_STATUS=FAIL; R_DETAIL="virsh list --state-running 执行失败（libvirtd 未运行？）"; return 1
    fi
    # 表体行首字段为数字 Id 即一台运行中 VM
    n=$(printf '%s\n' "$out" | awk '$1 ~ /^[0-9]+$/ {c++} END{print c+0}')
    R_DETAIL="运行中 VM=$n（需 =0，virsh list --state-running）"
    if [ "$n" -eq 0 ]; then return 0; fi
    R_STATUS=BUSY; return 1
}

check_process_running() {
    local n hit="" pid
    if [ -z "$CFG_PROC_NAMES" ]; then
        R_DETAIL="names 为空数组，无待检进程，视为通过"
        return 0
    fi
    if ! command -v pgrep >/dev/null 2>&1; then
        R_STATUS=FAIL; R_DETAIL="pgrep 命令不可用"; return 1
    fi
    for n in $CFG_PROC_NAMES; do
        # 精确匹配进程名（-x，非 -f 全文），§4.5
        if pid=$(pgrep -x "$n" 2>/dev/null); then
            hit="$hit $n(pid=$(printf '%s' "$pid" | tr '\n' ',' | sed 's/,$//'))"
        fi
    done
    if [ -z "$hit" ]; then
        R_DETAIL="names 全部无匹配（$CFG_PROC_NAMES，pgrep -x 精确匹配）"
        return 0
    fi
    R_DETAIL="命中进程:${hit}（需全部无匹配）"
    R_STATUS=BUSY; return 1
}

check_disk_scrub() {
    local md mp out detail_md detail_btrfs="" busy=0
    # ① /proc/mdstat：含进度条 [===>...] 且带 resync/recovery/reshape/check 关键字 = 进行中
    if [ ! -r /proc/mdstat ]; then
        R_STATUS=FAIL; R_DETAIL="无法读取 /proc/mdstat"; return 1
    fi
    md=$(grep -E '\[[^]]*>' /proc/mdstat 2>/dev/null | grep -Ei 'resync|recovery|reshape|check' | head -1)
    if [ -n "$md" ]; then
        detail_md="mdstat 有阵列操作进行中: $(printf '%s' "$md" | sed 's/^[[:space:]]*//')"
        busy=1
    else
        detail_md="mdstat 无 resync/recovery/reshape/check 进行中"
    fi
    # ② 每个 btrfs 挂载点 btrfs scrub status（ioctl 读内核态，不唤醒机械盘）
    if command -v btrfs >/dev/null 2>&1; then
        for mp in $(awk '$3=="btrfs"{print $2}' /proc/mounts 2>/dev/null); do
            if ! out=$(btrfs scrub status "$mp" 2>/dev/null); then
                R_STATUS=FAIL
                R_DETAIL="btrfs scrub status $mp 执行失败（非 root？）；$detail_md"
                return 1
            fi
            if printf '%s\n' "$out" | grep -qi 'Status:.*running'; then
                detail_btrfs="$detail_btrfs $mp:scrub运行中"
                busy=1
            else
                detail_btrfs="$detail_btrfs $mp:无scrub运行"
            fi
        done
        [ -n "$detail_btrfs" ] || detail_btrfs=" 无 btrfs 挂载点"
    else
        # 无 btrfs 工具即无 btrfs scrub 可能：跳过该部分记警告，不算测量失败
        log_warn "btrfs 命令不可用，disk_scrub 跳过 btrfs scrub 检测（mdstat 检测仍生效）"
        detail_btrfs=" btrfs 命令不可用，已跳过（记警告）"
    fi
    R_DETAIL="$detail_md；$detail_btrfs"
    [ "$busy" -eq 0 ] && return 0
    R_STATUS=BUSY; return 1
}

check_host_online() {
    local h up="" route_down="" rc err
    if [ -z "$CFG_HOSTS" ]; then
        R_DETAIL="hosts 为空数组，无待检主机，视为通过"
        return 0
    fi
    if ! command -v ping >/dev/null 2>&1; then
        R_STATUS=FAIL; R_DETAIL="ping 命令不可用"; return 1
    fi
    for h in $CFG_HOSTS; do
        # stderr 收入变量（首行写入 R_DETAIL），否则 rc>=2 时无法分辨权限/路由/解析失败
        err=$(LC_ALL=C ping -c 1 -W 1 "$h" 2>&1 >/dev/null)
        rc=$?
        err=$(printf '%s\n' "$err" | head -n 1)
        case $rc in
            0) up="$up $h" ;;
            1) : ;;   # 不可达
            *) # rc>=2：执行错误（非不可达），测量失败 fail-safe（防误判全部离线而误关机）
               # 仅用户显式启用后，明确的路由错误可视为离线；DNS/权限等错误仍失败。
               if [ "$CFG_HOST_ROUTE_OFFLINE" = true ]; then
                   case "$err" in
                       *"Network is unreachable"*|*"No route to host"*)
                           route_down="$route_down $h"; continue ;;
                   esac
               fi
               # cron 主流程以 root 运行，自带 CAP_NET_RAW，与 setcap 无关；
               # 只有应用用户身份的 dry-run 才可能缺权限
               if [ "$(id -u)" = "0" ]; then
                   R_STATUS=FAIL; R_DETAIL="ping $h 执行错误（rc=$rc${err:+：$err}）— 请检查目标地址是否与本机同网段、路由是否可达"; return 1
               fi
               R_STATUS=FAIL; R_DETAIL="ping $h 执行错误（rc=$rc${err:+：$err}，缺 cap_net_raw/setuid？请重跑部署命令）"; return 1 ;;
        esac
    done
    if [ -z "$up" ]; then
        R_DETAIL="hosts 全部不可达（$CFG_HOSTS，ping -c 1 -W 1）"
        [ -z "$route_down" ] || R_DETAIL="$R_DETAIL；路由不可达视为离线:${route_down}"
        return 0
    fi
    R_DETAIL="在线主机:${up}（需全部不可达）"
    R_STATUS=BUSY; return 1
}



# 主流程用：启用项任一不通过即短路返回 1（§4.3 run_all_enabled_checks）
run_all_checks() {
    local c
    for c in cpu load users ssh disk_io network min_uptime smb_sessions tcp_sessions download_active vm_running process_running disk_scrub host_online; do
        check_enabled "$c" || continue
        if ! "check_$c"; then
            if [ "$R_STATUS" = FAIL ]; then
                log_warn "检查测量失败（fail-safe 视为不通过）: $c — $R_DETAIL"
            else
                LAST_BUSY_CHECK="$c"
                LAST_BUSY_DETAIL="$R_DETAIL"
            fi
            return 1
        fi
    done
    return 0
}

# ================================================================
# --dry-run（§4.1）：完整检查逻辑逐项打印，不取锁、不写文件、绝不关机
# ================================================================

dry_run() {
    DRY_RUN=1
    local c st all_pass=1
    init_data_paths || exit 1
    printf 'fnos-shutdown-executor --dry-run（SCRIPT_VERSION=%s）\n' "$SCRIPT_VERSION"
    printf 'DATA_DIR=%s\n' "$DATA_DIR"
    read_config
    printf 'config: fallback=%s enabled=%s interval=%ss max_checks=%s\n' \
        "$CONFIG_FALLBACK" "$CFG_ENABLED" \
        "$CFG_INTERVAL" "$CFG_MAX_CHECKS"
    if skip_active; then
        printf 'skip: 生效中（未到期或解析失败 fail-safe）\n'
    else
        printf 'skip: 无\n'
    fi
    if in_window; then
        printf '关机计划: 当前在生效窗口内（按星期与例外日期判定，左闭右开）\n'
    else
        printf '关机计划: 当前不在生效窗口内（按星期与例外日期判定，左闭右开）\n'
    fi
    printf '检查项:\n'
    for c in cpu load users ssh disk_io network min_uptime smb_sessions tcp_sessions download_active vm_running process_running disk_scrub host_online; do
        if ! check_enabled "$c"; then
            printf '  [%-8s] SKIP disabled（视为通过，未采样）\n' "$c"
            continue
        fi
        if "check_$c"; then
            st=PASS
        else
            st=$R_STATUS
            all_pass=0
        fi
        printf '  [%-8s] %-4s %s\n' "$c" "$st" "$R_DETAIL"
    done
    if [ "$all_pass" -eq 1 ]; then
        printf '总体: 全部启用检查通过（真实运行此时会写 status=poweroff 并关机；dry-run 绝不关机）\n'
    else
        printf '总体: 存在未通过项（真实运行不会关机）\n'
    fi
}

# ================================================================
# 主流程（§4.3 伪代码即规约）
# ================================================================

usage() {
    cat >&2 <<'EOF'
用法: fnos-shutdown-executor.sh [--version|--dry-run|--privileged-dry-run|--verify]
      fnos-shutdown-executor.sh --install <数据目录>
      fnos-shutdown-executor.sh --verify-installation
      fnos-shutdown-executor.sh --uninstall
      fnos-shutdown-executor.sh --wake-inspect|--wake-validate|--wake-tick|--wake-prepare|--wake-clear
      fnos-shutdown-executor.sh --restart-inspect|--restart-validate|--restart-tick
  （无参数）  主流程：root 由 cron 触发，持锁后按 config.json 关机计划与检查项决定关机
  --version   输出 SCRIPT_VERSION 并退出（零副作用，任意用户）
  --dry-run   逐项打印十四项检查结果与实测值（不取锁、不写文件、绝不关机）
  --clear-logs  按标准输入的月份、快照和行号清理日志（仅 root）
  --privileged-dry-run  从 root 所有的固定配置读取数据目录后执行 dry-run（仅供精确 sudoers 规则）
  --verify    执行无副作用检查并立即写入部署心跳（绝不关机）
  --install <数据目录>  安装执行器、cron、数据目录锚点和受限 sudoers 规则（仅 root）
  --verify-installation 验证完整部署和受限提权入口并写入部署心跳（仅 root）
  --uninstall 移除执行器、cron、数据目录锚点和受限 sudoers 规则（仅 root）
EOF
}

require_root() {
    if [ "$(id -u)" != "0" ]; then
        printf '%s 必须以 root 运行\n' "$1" >&2
        return 1
    fi
}

validate_install_data_dir() {
    case "$1" in
        /*) ;;
        *) printf '数据目录必须是已存在的绝对目录\n' >&2; return 1 ;;
    esac
    if [ ! -d "$1" ]; then
        printf '数据目录不存在：%s\n' "$1" >&2
        return 1
    fi
    case "$1" in
        *$'\n'*|*$'\r'*) printf '数据目录不能包含换行符\n' >&2; return 1 ;;
    esac
}

# Older installations may have an app-owned executor directory. Repair only the
# directory itself; never follow a symlink or recursively change its contents.
prepare_exec_dir() {
    [ ! -L "$EXEC_DIR" ] || return 1
    mkdir -p -- "$EXEC_DIR" || return 1
    if [ "$(id -u)" = 0 ]; then
        chown -h 0:0 "$EXEC_DIR" || return 1
    fi
    chmod 755 "$EXEC_DIR"
}

register_deployment() {
    DATA_DIR=$1
    init_data_paths || return 1
    prepare_exec_dir || return 1
    local preserved
    preserved=$(prev_action)
    write_status "${preserved:-out_of_window}" false || return 1
}

privileged_sudoers_rule() {
    printf '%s\n' "$APP_USER ALL=(root) NOPASSWD: $INSTALLED_EXECUTOR --privileged-dry-run, $INSTALLED_EXECUTOR --clear-logs"
}

# Executed only by the already-installed root script, after its signed self-update.
# Upgrade only our exact old rule; preserve custom or incomplete deployments.
migrate_privileged_permissions() (
    [ "$(id -u)" = 0 ] && [ "$0" -ef "$INSTALLED_EXECUTOR" ] || exit 0
    local old current expected temp
    old="$APP_USER ALL=(root) NOPASSWD: $INSTALLED_EXECUTOR --privileged-dry-run"
    expected=$(privileged_sudoers_rule)
    current=$(cat "$SUDOERS_FILE" 2>/dev/null) || exit 0
    [ "$current" = "$expected" ] && exit 0
    [ "$current" = "$old" ] || exit 0
    [ ! -L "$SUDOERS_FILE" ] && [ ! -L "$PRIVILEGED_DATA_DIR_FILE" ] || exit 1
    [ "$(stat -c '%u:%g:%a' "$INSTALLED_EXECUTOR")" = '0:0:700' ] || exit 1
    [ "$(stat -c '%u:%g:%a' "$PRIVILEGED_DATA_DIR_FILE")" = '0:0:600' ] || exit 1
    [ "$(stat -c '%u:%g:%a' "$SUDOERS_FILE")" = '0:0:440' ] || exit 1
    temp=$(mktemp "${SUDOERS_FILE}.XXXXXX") || exit 1
    trap 'rm -f -- "$temp"' EXIT
    privileged_sudoers_rule > "$temp" || exit 1
    chown 0:0 "$temp" && chmod 440 "$temp" || exit 1
    /usr/sbin/visudo -cf "$temp" >/dev/null || exit 1
    sync -f "$temp" 2>/dev/null || sync "$temp" 2>/dev/null || sync
    mv -f -- "$temp" "$SUDOERS_FILE"
)

# The installed, signature-verified root executor may add only its exact restart cron.
# Existing custom or symbolic-link files are never overwritten.
ensure_restart_service() (
    [ "$(id -u)" = 0 ] && [ "$0" -ef "$INSTALLED_EXECUTOR" ] || exit 0
    local expected current temp
    expected="* * * * * root $INSTALLED_EXECUTOR --restart-tick"
    if [ -e "$RESTART_CRON_FILE" ] || [ -L "$RESTART_CRON_FILE" ]; then
        [ ! -L "$RESTART_CRON_FILE" ] || exit 1
        current=$(cat "$RESTART_CRON_FILE" 2>/dev/null) || exit 1
        [ "$current" = "$expected" ]
        return
    fi
    temp=$(mktemp /etc/cron.d/.fnos-restart.XXXXXX) || exit 1
    trap 'rm -f -- "$temp"' EXIT
    printf '%s\n' "$expected" > "$temp" || exit 1
    chown 0:0 "$temp" && chmod 644 "$temp" || exit 1
    sync -f "$temp" 2>/dev/null || sync "$temp" 2>/dev/null || sync
    mv -f -- "$temp" "$RESTART_CRON_FILE"
)

install_executor() {
    local data_dir=$1 tmp_dir ping_bin rc=0
    require_root "--install" || return 1
    validate_install_data_dir "$data_dir" || return 1
    /usr/bin/python3 -I -c 'import sys; assert sys.version_info >= (3, 8)' || {
        printf '开机计划需要系统 /usr/bin/python3（3.8 或更高版本）\n' >&2; return 1;
    }
    command -v systemctl >/dev/null || return 1
    id "$APP_USER" >/dev/null 2>&1 || {
        printf '应用用户不存在：%s\n' "$APP_USER" >&2
        return 1
    }
    [ -x /usr/sbin/visudo ] || {
        printf '缺少 /usr/sbin/visudo\n' >&2
        return 1
    }
    ping_bin=$(command -v ping 2>/dev/null) || ping_bin=""
    [ -n "$ping_bin" ] || {
        printf '找不到系统 ping 命令\n' >&2
        return 1
    }
    tmp_dir=$(mktemp -d) || return 1
    printf '%s\n' "$data_dir" > "$tmp_dir/data-dir"
    privileged_sudoers_rule > "$tmp_dir/sudoers"
    printf '*/10 * * * * root FNOS_SHUTDOWN_DATA_DIR=%q %q\n' "$data_dir" "$INSTALLED_EXECUTOR" > "$tmp_dir/cron"

    if ! /usr/sbin/visudo -cf "$tmp_dir/sudoers"; then
        printf 'sudoers 规则校验失败，未安装\n' >&2; rc=1
    elif ! install -m 700 -o root -g root "$0" "$INSTALLED_EXECUTOR"; then
        printf '安装执行器失败\n' >&2; rc=1
    elif ! install -m 600 -o root -g root "$tmp_dir/data-dir" "$PRIVILEGED_DATA_DIR_FILE"; then
        printf '安装数据目录锚点失败\n' >&2; rc=1
    elif ! install -m 440 -o root -g root "$tmp_dir/sudoers" "$SUDOERS_FILE"; then
        printf '安装 sudoers 规则失败\n' >&2; rc=1
    elif ! install -m 644 -o root -g root "$tmp_dir/cron" "$CRON_FILE"; then
        printf '安装 cron 规则失败\n' >&2; rc=1
    elif ! setcap cap_net_raw+ep "$ping_bin"; then
        printf '设置 ping capability 失败\n' >&2; rc=1
    elif ! sudo -u "$APP_USER" "$ping_bin" -c 1 -W 1 127.0.0.1 >/dev/null; then
        printf '应用用户 ping 验证失败\n' >&2; rc=1
    elif ! sudo -u "$APP_USER" sudo -n "$INSTALLED_EXECUTOR" --privileged-dry-run >/dev/null; then
        printf '应用用户受限 dry-run 验证失败\n' >&2; rc=1
    elif ! register_deployment "$data_dir"; then
        printf '写入部署心跳失败\n' >&2; rc=1
    fi

    rm -f "$tmp_dir/data-dir" "$tmp_dir/sudoers" "$tmp_dir/cron"
    rmdir "$tmp_dir" 2>/dev/null || true
    [ "$rc" -eq 0 ] || return "$rc"
    install_wake_service "$data_dir" || return 1
    install_restart_service || return 1
    printf '安装并验证成功（SCRIPT_VERSION=%s，DATA_DIR=%s）\n' "$SCRIPT_VERSION" "$data_dir"
}

verify_installation() {
    local meta data_dir ping_bin expected_rule expected_cron
    require_root "--verify-installation" || return 1
    meta=$(stat -c '%u:%g:%a' "$INSTALLED_EXECUTOR" 2>/dev/null) || meta=""
    [ "$meta" = "0:0:700" ] || {
        printf '%s 必须为 root:root 700\n' "$INSTALLED_EXECUTOR" >&2; return 1;
    }
    meta=$(stat -c '%u:%g:%a' "$PRIVILEGED_DATA_DIR_FILE" 2>/dev/null) || meta=""
    [ "$meta" = "0:0:600" ] || {
        printf '%s 必须为 root:root 600\n' "$PRIVILEGED_DATA_DIR_FILE" >&2; return 1;
    }
    data_dir=""
    IFS= read -r data_dir < "$PRIVILEGED_DATA_DIR_FILE" || [ -n "$data_dir" ]
    validate_install_data_dir "$data_dir" || return 1
    expected_rule=$(privileged_sudoers_rule)
    meta=$(stat -c '%u:%g:%a' "$SUDOERS_FILE" 2>/dev/null) || meta=""
    [ "$meta" = "0:0:440" ] || {
        printf '%s 必须为 root:root 440\n' "$SUDOERS_FILE" >&2; return 1;
    }
    [ "$(cat "$SUDOERS_FILE" 2>/dev/null)" = "$expected_rule" ] || {
        printf 'sudoers 规则内容不匹配\n' >&2; return 1;
    }
    /usr/sbin/visudo -cf "$SUDOERS_FILE" >/dev/null || return 1
    meta=$(stat -c '%u:%g:%a' "$CRON_FILE" 2>/dev/null) || meta=""
    [ "$meta" = "0:0:644" ] || {
        printf '%s 必须为 root:root 644\n' "$CRON_FILE" >&2; return 1;
    }
    printf -v expected_cron '*/10 * * * * root FNOS_SHUTDOWN_DATA_DIR=%q %q' "$data_dir" "$INSTALLED_EXECUTOR"
    [ "$(cat "$CRON_FILE" 2>/dev/null)" = "$expected_cron" ] || {
        printf 'cron 规则内容不匹配\n' >&2; return 1;
    }
    ping_bin=$(command -v ping 2>/dev/null) || ping_bin=""
    [ -n "$ping_bin" ] || { printf '找不到系统 ping 命令\n' >&2; return 1; }
    sudo -u "$APP_USER" "$ping_bin" -c 1 -W 1 127.0.0.1 >/dev/null || return 1
    sudo -u "$APP_USER" sudo -n "$INSTALLED_EXECUTOR" --privileged-dry-run || return 1
    register_deployment "$data_dir" || return 1
    [ -f /etc/cron.d/fnos-shutdown-wake ] && systemctl is-active --quiet fnos-shutdown-wake.service || {
        printf '开机计划服务尚未部署，请重新运行部署命令\n' >&2; return 1;
    }
    [ -f "$RESTART_CRON_FILE" ] && [ "$(cat "$RESTART_CRON_FILE")" = "* * * * * root $INSTALLED_EXECUTOR --restart-tick" ] || {
        printf '定时重启服务尚未部署，请重新运行部署命令\n' >&2; return 1;
    }
    printf '部署验证通过（SCRIPT_VERSION=%s，DATA_DIR=%s）\n' "$SCRIPT_VERSION" "$data_dir"
}

uninstall_executor() {
    require_root "--uninstall" || return 1
    if [ -f /etc/systemd/system/fnos-shutdown-wake.service ] || [ -f /etc/cron.d/fnos-shutdown-wake ] || [ -f /var/lib/fnos-shutdown-wake/status.json ]; then
        rm -f /etc/cron.d/fnos-shutdown-wake
        if [ -f /etc/systemd/system/fnos-shutdown-wake.service ]; then
            # A failing shutdown hook must not make cleanup impossible.
            systemctl disable --now fnos-shutdown-wake.service || printf '服务停止时报告错误，继续清理拥有的 RTC 闹钟\n' >&2
        fi
        wake_runtime clear || return 1
        rm -f /etc/systemd/system/fnos-shutdown-wake.service
        systemctl daemon-reload || return 1
    fi
    rm -f "$CRON_FILE" "$RESTART_CRON_FILE" "$PRIVILEGED_DATA_DIR_FILE" "$SUDOERS_FILE" "$INSTALLED_EXECUTOR"
    printf '执行器、cron、数据目录锚点和受限 sudoers 规则已移除；ping capability 保留\n'
}

load_privileged_data_dir() {
    local meta
    if [ "$(id -u)" != "0" ]; then
        printf '特权入口必须以 root 运行\n' >&2
        exit 1
    fi
    if [ ! -f "$PRIVILEGED_DATA_DIR_FILE" ]; then
        printf '缺少 %s；请在应用部署页重新执行一键部署命令\n' "$PRIVILEGED_DATA_DIR_FILE" >&2
        exit 1
    fi
    meta=$(stat -c '%u:%g:%a' "$PRIVILEGED_DATA_DIR_FILE" 2>/dev/null) || meta=""
    if [ "$meta" != "0:0:600" ]; then
        printf '%s 必须为 root:root 600\n' "$PRIVILEGED_DATA_DIR_FILE" >&2
        exit 1
    fi
    DATA_DIR=""
    IFS= read -r DATA_DIR < "$PRIVILEGED_DATA_DIR_FILE" || [ -n "$DATA_DIR" ]
}

privileged_dry_run() { load_privileged_data_dir && dry_run; }

# Only delete line numbers from a hash-verified monthly log. No caller-supplied paths or commands.
privileged_clear_logs() (
    load_privileged_data_dir || exit 1
    init_data_paths || exit 1
    exec 9>/run/fnos-shutdown.lock || exit 2
    flock -n 9 || { printf '执行器正在运行，请稍后重试\n' >&2; exit 2; }
    prepare_exec_dir && cd -- "$EXEC_DIR" || exit 1
    [ "$(stat -c '%u:%g:%a' .)" = '0:0:755' ] || { printf '日志目录权限异常，未清理\n' >&2; exit 1; }
    umask 077
    local temp month snapshot actual file
    temp=$(mktemp -d .clear-logs.XXXXXX) || exit 1
    trap 'rm -rf -- "$temp"' EXIT
    head -c 4194305 > "$temp/request"
    [ "$(wc -c < "$temp/request")" -le 4194304 ] || exit 3
    { IFS= read -r month; IFS= read -r snapshot; cat > "$temp/indices"; } < "$temp/request"
    [[ "$month" =~ ^[0-9]{4}-(0[1-9]|1[0-2])$ ]] && [[ "$snapshot" =~ ^[a-f0-9]{64}$ ]] || exit 3
    awk '($0 !~ /^[1-9][0-9]*$/ || length($0)>10 || $0<=prev) {bad=1} {prev=$0} END {exit bad || NR==0}' "$temp/indices" || exit 3
    file="$month.log"
    [ -f "$file" ] && [ ! -L "$file" ] || exit 3
    actual=$(openssl dgst -sha256 "$file" | awk '{print $NF}')
    [ "$actual" = "$snapshot" ] || { printf '日志已变化，请重新预览并确认\n' >&2; exit 4; }
    awk 'NR==FNR {skip[$1]=1; next} !(FNR in skip)' "$temp/indices" "$file" > "$temp/kept" || exit 1
    chmod 644 "$temp/kept" || exit 1
    sync -f "$temp/kept" 2>/dev/null || sync "$temp/kept" 2>/dev/null || sync
    mv -- "$temp/kept" "$file"
)

# ---------- §3.6 签名自更新 ----------
# 包内脚本版本与自身不同 → 验签 → 通过则原子替换 $0 并 exec 新版；任何失败都记日志后继续旧版。
self_update() {
    [ -f "$APP_SRC_SCRIPT" ] || return 0
    # 从包内位置直接运行（开发联调）时不自我替换
    [ "$APP_SRC_SCRIPT" -ef "$0" ] && return 0
    local src_ver
    src_ver=$(sed -n 's/^SCRIPT_VERSION="\([^"]*\)"$/\1/p' "$APP_SRC_SCRIPT" | head -n 1)
    [ -n "$src_ver" ] || return 0
    [ "$src_ver" = "$SCRIPT_VERSION" ] && return 0

    local sig="$APP_SRC_SCRIPT.sig" pub_file
    if [ ! -f "$sig" ]; then
        log_info "自更新跳过：包内脚本 v$src_ver 缺少签名文件（当前 v$SCRIPT_VERSION）"
        return 0
    fi
    pub_file=$(mktemp) || return 0
    printf '%s\n' "$SELF_UPDATE_PUBKEY" > "$pub_file"
    if ! openssl dgst -sha256 -verify "$pub_file" -signature "$sig" "$APP_SRC_SCRIPT" >/dev/null 2>&1; then
        rm -f "$pub_file"
        log_info "警告: 自更新验签失败（包内 v$src_ver，当前 v$SCRIPT_VERSION），继续以旧版运行"
        return 0
    fi
    rm -f "$pub_file"

    local self="$0" self_dir tmp
    self_dir=$(dirname "$self")
    tmp="$self_dir/.fnos-shutdown-executor.tmp.$$"
    if ! cat "$APP_SRC_SCRIPT" > "$tmp" 2>/dev/null; then
        log_info "警告: 自更新写入临时文件失败，继续以旧版运行"
        rm -f "$tmp"
        return 0
    fi
    chmod 700 "$tmp" 2>/dev/null
    if ! mv -f "$tmp" "$self" 2>/dev/null; then
        log_info "警告: 自更新替换 $self 失败（权限不足？），继续以旧版运行"
        rm -f "$tmp"
        return 0
    fi
    log_info "自更新完成：v$SCRIPT_VERSION → v$src_ver，重新执行"
    exec "$self" "$@"
}

# Verify the installation and register a successful deployment immediately.
# The dry-run checks never enter the poweroff path.
verify() {
    dry_run || exit 1
    if ! init_data_paths; then
        exit 1
    fi
    prepare_exec_dir || exit 1
    local preserved
    preserved=$(prev_action)
    write_status "${preserved:-out_of_window}" false || exit 1
    printf 'verified and deployed (SCRIPT_VERSION=%s)\n' "$SCRIPT_VERSION"
}

# ---------- §3.4 日志保留：仅保留最近 6 个月（含当月），每次触发清理 ----------
prune_logs() {
    local cutoff f ym
    cutoff=$(date -d '-5 months' '+%Y-%m')
    for f in "$EXEC_DIR"/????-??.log; do
        [ -e "$f" ] || continue
        ym=$(basename "$f" .log)
        # YYYY-MM 字典序即时间序
        if [[ "$ym" < "$cutoff" ]]; then
            rm -f "$f"
            log_info "清理过期日志：$ym.log（保留最近 6 个月）"
        fi
    done
}

main() {
    # 持锁（§4.3）：另一实例持有则 exit 2
    if ! exec 9>"$LOCK_FILE"; then
        printf '无法打开锁文件 %s\n' "$LOCK_FILE" >&2
        exit 2
    fi
    if ! flock -n 9; then
        printf '另一实例持有锁 %s，退出\n' "$LOCK_FILE" >&2
        exit 2
    fi

    # §3.6：取锁后先自更新（成功则 exec 新版，由新版写标记行）；--version/--dry-run 不经此路径
    self_update "$@"
    # DATA_DIR 不允许猜测。旧 cron 未传变量时先完成自更新，再 fail-safe 退出，等待用户重跑部署命令。
    init_data_paths || exit 0
    prepare_exec_dir || exit 1
    # 懒写分隔行：正常触发与轮询不写日志，异常、清理和实际终态按次分组。
    LOG_SESSION_ID="$(now_iso)-$$"

    migrate_privileged_permissions || log_warn "受限清理权限自动升级失败，可在部署页手动修复"
    ensure_restart_service || log_warn "定时重启 cron 自动补齐失败；已有自定义文件不会被覆盖"
    prune_logs

    read_config
    if [ "$CFG_ENABLED" != "true" ]; then
        write_status disabled false
        exit 0
    fi
    if skip_active; then
        write_status skipped false
        exit 0
    fi
    if ! in_window; then
        write_status out_of_window false
        exit 0
    fi

    write_status monitoring true

    local round=0
    while [ "$round" -lt "$CFG_MAX_CHECKS" ]; do
        round=$(( round + 1 ))
        read_config   # 每轮重读（§3.1 读取时机）
        if [ "$CFG_ENABLED" != "true" ]; then
            log_info "[result=disabled] 第 $round 轮：enabled=false，退出"
            write_status disabled false
            exit 0
        fi
        if skip_active; then
            log_info "[result=skipped] 第 $round 轮：skip.json 生效，退出"
            write_status skipped false
            exit 0
        fi
        if ! in_window; then
            log_info "[result=window_end] 第 $round 轮：离开工作时段，正常结束"
            write_status window_end false
            exit 0
        fi
        write_status monitoring true   # 每轮刷新 last_trigger（§3.3）
        if run_all_checks; then
            # Wake preparation is independent of the long-running smart-shutdown lock.
            # Old installations without wake configuration keep their previous behavior.
            if [ -e "$DATA_DIR/wake.json" ] || [ -f /etc/cron.d/fnos-shutdown-wake ]; then
                if ! wake_runtime prepare; then
                    log_info "[result=error] 开机闹钟准备失败，本次自动关机已阻止；请检查开机计划页"
                    write_status wake_failed false
                    exit 1
                fi
            fi
            log_info "[result=poweroff] 第 $round 轮：全部启用检查通过，执行关机"
            write_status poweroff false   # 先落状态再动作（§4.3）
            shopt -s execfail
            exec /sbin/poweroff
            log_info "[result=error] 关机命令执行失败"
            write_status poweroff_failed false
            exit 1
        fi
        sleep "$CFG_INTERVAL"
    done

    if [ -n "$LAST_BUSY_CHECK" ]; then
        log_info "[result=max_rounds_reached] 达到 max_checks=$CFG_MAX_CHECKS 未关机；最后阻断: $LAST_BUSY_CHECK — $LAST_BUSY_DETAIL"
    else
        log_info "[result=max_rounds_reached] 达到 max_checks=$CFG_MAX_CHECKS 未关机，退出"
    fi
    write_status max_rounds_reached false
    exit 0
}

# BEGIN EMBEDDED WAKE RUNTIME
wake_runtime() {
    local wake_source
    wake_source=$(cat <<'FNOS_WAKE_PY'
"""RTC scheduling runtime. Embedded in the signed executor; no third-party imports.
All privileged paths are fixed. Test doubles are constructor arguments, never environment flags.
"""
import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import time

VERSION = "1.1.0"
LIMIT = 65536
STATE = Path('/var/lib/fnos-shutdown-wake/status.json')
RESTART_STATE = Path('/var/lib/fnos-shutdown-restart/status.json')
ANCHOR = Path('/etc/fnos-shutdown-data-dir')
DEFAULT = dict(version=1, enabled=False, device='auto', alarm_policy='preserve', plans=[])
RESTART_DEFAULT = dict(version=1, enabled=False, plans=[])


def validate(value):
    def need(ok, message):
        if not ok:
            raise ValueError(message)
    need(isinstance(value, dict), '开机配置必须为对象')
    need(type(value.get('version')) is int and value['version'] == 1, '不支持的开机配置版本')
    need(type(value.get('enabled')) is bool, '总开关必须为布尔值')
    device = value.get('device')
    need(isinstance(device, str) and (device == 'auto' or re.fullmatch(r'rtc[0-9]{1,3}', device)), 'RTC 设备无效')
    need(value.get('alarm_policy') in ('preserve', 'replace'), '闹钟冲突策略无效')
    return dict(version=1, enabled=value['enabled'], device=device, alarm_policy=value['alarm_policy'], plans=validate_plans(value.get('plans'), '开机'))


def validate_plans(plans, action):
    def need(ok, message):
        if not ok:
            raise ValueError(message)
    need(isinstance(plans, list) and len(plans) <= 64, '最多配置 64 个%s计划' % action)
    ids, slots, cleaned = set(), {}, []
    for p in plans:
        need(isinstance(p, dict), '计划必须为对象')
        ident = p.get('id')
        need(isinstance(ident, str) and re.fullmatch(r'[A-Za-z0-9_-]{1,64}', ident) and ident not in ids, '计划 ID 无效或重复')
        ids.add(ident)
        need(type(p.get('enabled')) is bool, '计划开关必须为布尔值')
        clock = p.get('time')
        need(isinstance(clock, str) and re.fullmatch(r'(?:[01][0-9]|2[0-3]):[0-5][0-9]', clock), '请输入合法的%s时间' % action)
        days = p.get('weekdays')
        need(isinstance(days, list) and 1 <= len(days) <= 7 and all(type(d) is int and 0 <= d <= 6 for d in days) and len(set(days)) == len(days), '请选择不重复的星期（0–6）')
        note = p.get('note', '')
        need(isinstance(note, str) and len(note) <= 120 and not any(ord(c) < 32 for c in note), '备注最多 120 字，不能包含控制字符')
        if p['enabled']:
            for day in days:
                slot = (day, clock)
                need(slot not in slots, '启用计划在同一星期和时间重复，请调整或停用其中一条')
                slots[slot] = ident
        cleaned.append(dict(id=ident, enabled=p['enabled'], time=clock, weekdays=sorted(days), note=note))
    return cleaned


def validate_restart(value):
    if not isinstance(value, dict):
        raise ValueError('重启配置必须为对象')
    if type(value.get('version')) is not int or value['version'] != 1:
        raise ValueError('不支持的重启配置版本')
    if type(value.get('enabled')) is not bool:
        raise ValueError('总开关必须为布尔值')
    return dict(version=1, enabled=value['enabled'], plans=validate_plans(value.get('plans'), '重启'))


def events(config, now=None, days=7):
    """Local wall times use libc timezone rules per date, including DST.
    Nonexistent DST times are skipped; ambiguous times execute once (earliest future fold).
    """
    now = time.time() if now is None else now
    start = dt.datetime.fromtimestamp(now).date()
    result = []
    for offset in range(days + 1):
        day = start + dt.timedelta(days=offset)
        for plan in config['plans']:
            if not plan['enabled'] or (day.weekday() + 1) % 7 not in plan['weekdays']:
                continue
            hour, minute = map(int, plan['time'].split(':'))
            wall = dt.datetime(day.year, day.month, day.day, hour, minute)
            candidates = {wall.replace(fold=f).timestamp() for f in (0, 1)}
            candidates = [t for t in candidates if dt.datetime.fromtimestamp(t) == wall]
            # Pick the first fold even if it has passed: no double execution that day.
            timestamp = min(candidates) if candidates else 0
            if timestamp > now:
                result.append(dict(id=plan['id'], note=plan['note'], timestamp=int(timestamp), at=dt.datetime.fromtimestamp(timestamp).astimezone().isoformat()))
    return sorted(result, key=lambda item: (item['timestamp'], item['id']))


def due_event(config, now=None):
    now = time.time() if now is None else now
    local = dt.datetime.fromtimestamp(now)
    if local.fold:
        return None
    weekday = (local.weekday() + 1) % 7
    clock = local.strftime('%H:%M')
    for plan in config['plans']:
        if plan['enabled'] and plan['time'] == clock and weekday in plan['weekdays']:
            return dict(id=plan['id'], note=plan['note'], timestamp=int(now), at=local.astimezone().isoformat(), slot=local.strftime('%Y-%m-%dT%H:%M'))
    return None


def read_json(path, default=None):
    try:
        fd = os.open(str(path), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        if default is not None:
            return default
        raise
    with os.fdopen(fd, 'rb') as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise ValueError('配置或状态必须为普通文件')
        data = handle.read(LIMIT + 1)
    if len(data) > LIMIT:
        raise ValueError('配置或状态超过 64 KiB')
    return json.loads(data)


def atomic_json(path, value):
    fd, name = tempfile.mkstemp(prefix='.power-', dir=str(path.parent))
    try:
        with os.fdopen(fd, 'w') as handle:
            json.dump(value, handle, ensure_ascii=False)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(name, 0o644)
        os.replace(name, path)
        directory = os.open(str(path.parent), os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(name):
            os.unlink(name)


class Rtc:
    def __init__(self, root=Path('/sys/class/rtc')):
        self.root = root

    def path(self, device, name):
        if not re.fullmatch(r'rtc[0-9]{1,3}', device):
            raise ValueError('RTC 设备名无效')
        return self.root / device / name

    def alarm(self, device):
        return int(self.path(device, 'wakealarm').read_text().strip() or '0')

    def offset(self, device):
        before = time.time()
        raw = int(self.path(device, 'since_epoch').read_text().strip())
        delta = raw - (before + time.time()) / 2
        rounded = round(delta / 900) * 900
        if abs(rounded) > 14 * 3600 or abs(delta - rounded) > 120:
            raise ValueError('RTC 与系统时钟偏差异常，请先校准系统时间和硬件时钟')
        return rounded

    def write(self, device, value):
        self.path(device, 'wakealarm').write_text(str(value) + '\n')

    def set(self, device, value):
        old = self.alarm(device)
        try:
            self.write(device, 0)
            if value:
                self.write(device, value)
            if self.alarm(device) != value:
                raise ValueError('RTC 闹钟写入后的读回值不一致')
        except Exception as exc:
            try:
                self.write(device, 0)
                if old:
                    self.write(device, old)
            except Exception as restore:
                raise ValueError('RTC 写入失败且旧闹钟恢复失败：%s；%s' % (exc, restore)) from exc
            raise

    def devices(self):
        result = []
        for path in sorted(self.root.glob('rtc*')):
            if not re.fullmatch(r'rtc[0-9]{1,3}', path.name):
                continue
            entry = dict(id=path.name, name=path.name, available=False, alarm=None, offset=None, error=None)
            try:
                entry['name'] = (path / 'name').read_text().strip()
            except OSError:
                pass
            try:
                entry['alarm'] = self.alarm(path.name)
                entry['offset'] = self.offset(path.name)
                entry['available'] = True
            except (OSError, ValueError) as exc:
                entry['error'] = str(exc)
            result.append(entry)
        return result


class Scheduler:
    def __init__(self, rtc, state_path=STATE):
        self.rtc = rtc
        self.path = state_path
        self.state = read_json(state_path, {})
        if not isinstance(self.state, dict):
            raise ValueError('开机执行器状态损坏；请检查 root 状态文件')

    def save(self):
        self.state['version'] = VERSION
        self.state['checked_at'] = dt.datetime.now().astimezone().isoformat()
        atomic_json(self.path, self.state)

    def record(self, message):
        history = self.state.get('history', [])
        if not isinstance(history, list):
            history = []
        if not history or history[0].get('message') != message:
            history.insert(0, dict(at=dt.datetime.now().astimezone().isoformat(), message=message))
        self.state['history'] = history[:30]

    def release(self):
        owned = self.state.get('owned')
        if owned:
            # Never erase another program's alarm, even when disabled or uninstalled.
            if self.rtc.alarm(owned['device']) == owned['alarm']:
                self.rtc.set(owned['device'], 0)
            self.state.pop('owned', None)
        self.state['next_wake'] = None

    def sync(self, config, now=None, preparing=False):
        now = time.time() if now is None else now
        self.state['applied_config'] = config
        if not config['enabled'] or not any(p['enabled'] for p in config['plans']):
            self.release()
            self.state['result'] = 'disabled'
            self.state['error'] = None
            self.record('开机计划已停用，已释放本应用持有的闹钟')
            self.save()
            return
        # A weekly occurrence can disappear in a DST gap; include the next week.
        candidates = events(config, now, days=14)
        if not candidates:
            raise ValueError('无法计算下一次开机时间')
        target = candidates[0]['timestamp']
        devices = self.rtc.devices()
        available = [d['id'] for d in devices if d['available']]
        selected = config['device']
        if selected == 'auto':
            if len(available) != 1:
                raise ValueError('未发现可用 RTC' if not available else '发现多个 RTC，请手动选择唤醒设备')
            selected = available[0]
        if selected not in available:
            raise ValueError('所选 RTC 不可用，请检查接口、权限和时钟偏差')
        offset = self.rtc.offset(selected)
        raw_target = target + offset
        owned = self.state.get('owned')
        switching = owned and owned['device'] != selected
        current = self.rtc.alarm(selected)
        own_current = owned and owned['device'] == selected and owned['alarm'] == current
        # Ignore already-expired alarms; kernel drivers may keep their old value.
        foreign = current > now + offset and not own_current
        if foreign and config['alarm_policy'] != 'replace':
            raise ValueError('RTC 已有其他程序的闹钟；已保留，请取消外部计划或明确选择接管')
        if current != raw_target or not own_current:
            self.rtc.set(selected, raw_target)
        if switching:
            # Keep the working alarm until the replacement has passed readback.
            try:
                self.release()
            except Exception as exc:
                try:
                    # Do not overwrite an alarm changed by another program.
                    if self.rtc.alarm(selected) == raw_target:
                        self.rtc.set(selected, current)
                except Exception as restore:
                    raise ValueError('RTC 切换失败且新设备闹钟恢复失败：%s；%s' % (exc, restore)) from exc
                raise
        self.state.update(owned=dict(device=selected, alarm=raw_target), next_wake=target, offset=offset, result='armed', error=None)
        self.record('闹钟已写入并读回校验：%s · %s' % (selected, candidates[0]['at']))
        self.save()
        if preparing and target - now < 120:
            raise ValueError('距离开机时间不足 2 分钟，本次自动关机已阻止，请稍后重试')


class RestartScheduler:
    def __init__(self, state_path=RESTART_STATE):
        self.path = state_path
        self.state = read_json(state_path, {})
        if not isinstance(self.state, dict):
            raise ValueError('重启执行器状态损坏；请检查 root 状态文件')

    def save(self):
        self.state['version'] = VERSION
        self.state['checked_at'] = dt.datetime.now().astimezone().isoformat()
        atomic_json(self.path, self.state)

    def log(self, data_dir, message, now=None):
        directory = data_dir / 'executor'
        meta = directory.lstat()
        if not stat.S_ISDIR(meta.st_mode):
            raise ValueError('日志目录无效')
        now = dt.datetime.fromtimestamp(now).astimezone() if now is not None else dt.datetime.now().astimezone()
        path = directory / (now.strftime('%Y-%m') + '.log')
        flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW
        fd = os.open(str(path), flags, 0o644)
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise ValueError('日志必须为普通文件')
            os.write(fd, ('[%s] %s\n' % (now.strftime('%Y-%m-%d %H:%M:%S'), message)).encode())
        finally:
            os.close(fd)

    def tick(self, config, data_dir, now=None, action=None):
        now = time.time() if now is None else now
        action = action or (lambda: os.execv('/sbin/reboot', ['/sbin/reboot']))
        future = events(config, now, days=14)
        active = config['enabled'] and any(p['enabled'] for p in config['plans'])
        self.state.update(applied_config=config, next_restart=future[0]['timestamp'] if active and future else None, error=None)
        if not active:
            self.state['result'] = 'disabled'
            self.save()
            return None
        due = due_event(config, now)
        if not due:
            self.state['result'] = 'armed'
            self.save()
            return None
        if self.state.get('last_slot') == due['slot']:
            self.save()
            return None
        self.state.update(result='restart', last_slot=due['slot'], last_run=due)
        self.save()
        try:
            script_version = os.environ.get('FNOS_SHUTDOWN_SCRIPT_VERSION', '')
            version = '，v%s' % script_version if script_version else ''
            self.log(data_dir, '=== 定时重启（source=restart%s，run=%s-%s）===' % (version, due['at'], os.getpid()), now)
            self.log(data_dir, '[source=restart] 计划到点：%s%s' % (due['at'], ' · ' + due['note'] if due['note'] else ''), now)
            self.log(data_dir, '[result=restart] 已发起定时重启', now)
            action()
        except Exception as exc:
            self.state.update(result='error', error=str(exc))
            self.save()
            try:
                self.log(data_dir, '[result=error] 定时重启执行失败：%s' % exc, now)
            except Exception:
                pass
            raise
        return due


def anchored_data():
    meta = ANCHOR.lstat()
    if not stat.S_ISREG(meta.st_mode) or meta.st_uid != 0 or meta.st_gid != 0 or stat.S_IMODE(meta.st_mode) != 0o600:
        raise ValueError('请重新部署：数据目录锚点必须为 root:root 600 普通文件')
    raw = ANCHOR.read_text().strip()
    path = Path(raw)
    if not path.is_absolute() or str(path) == '/' or '\n' in raw or '\r' in raw:
        raise ValueError('数据目录锚点无效')
    return path


def inspect(config):
    state, status_error = None, None
    try:
        state = read_json(STATE, {})
    except (OSError, ValueError) as exc:
        status_error = str(exc)
    now = time.time()
    # Next wake may lie beyond the preview when this week's wall time is skipped.
    future = events(config, now, days=14)
    end = (dt.datetime.fromtimestamp(now) + dt.timedelta(days=7)).timestamp()
    return dict(config=config, devices=Rtc().devices(), preview=[e for e in future if e['timestamp'] < end], next_wake=future[0] if future else None,
                state=state, status_error=status_error, timezone=dt.datetime.now().astimezone().tzname(),
                server_time=dt.datetime.now().astimezone().isoformat(),
                installed=Path('/etc/cron.d/fnos-shutdown-wake').is_file() and Path('/etc/systemd/system/fnos-shutdown-wake.service').is_file())


def restart_inspect(config):
    state, status_error = None, None
    try:
        state = read_json(RESTART_STATE, {})
    except (OSError, ValueError) as exc:
        status_error = str(exc)
    now = time.time()
    future = events(config, now, days=14)
    end = (dt.datetime.fromtimestamp(now) + dt.timedelta(days=7)).timestamp()
    return dict(config=config, preview=[e for e in future if e['timestamp'] < end], next_restart=future[0] if future else None,
                state=state, status_error=status_error, timezone=dt.datetime.now().astimezone().tzname(),
                server_time=dt.datetime.now().astimezone().isoformat(),
                installed=Path('/etc/cron.d/fnos-shutdown-restart').is_file())


def restart_tick():
    if os.geteuid() != 0:
        raise ValueError('非法调用或没有 root 权限')
    import signal
    def timeout(_signum, _frame):
        raise TimeoutError('等待定时重启锁超时')
    signal.signal(signal.SIGALRM, timeout)
    fd = os.open('/run/fnos-shutdown-restart.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as lock:
        signal.alarm(15)
        fcntl.flock(lock, fcntl.LOCK_EX)
        signal.alarm(0)
        RESTART_STATE.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
        meta = RESTART_STATE.parent.lstat()
        if not stat.S_ISDIR(meta.st_mode) or meta.st_uid != 0 or meta.st_mode & 0o022:
            raise ValueError('重启状态目录必须为 root 所有且不可被其他用户写入')
        scheduler = RestartScheduler()
        try:
            data_dir = anchored_data()
            if not data_dir.is_dir():
                raise ValueError('应用数据目录不存在，本次定时重启已跳过')
            config = validate_restart(read_json(data_dir / 'restart.json', RESTART_DEFAULT.copy()))
            scheduler.tick(config, data_dir)
        except Exception as exc:
            scheduler.state.update(result='error', error=str(exc))
            scheduler.save()
            raise


def main(mode):
    if mode in ('inspect', 'validate', 'restart-inspect', 'restart-validate'):
        raw = sys.stdin.buffer.read(LIMIT + 1)
        if len(raw) > LIMIT:
            raise ValueError('配置超过 64 KiB')
        restart = mode.startswith('restart-')
        config = validate_restart(json.loads(raw)) if restart else validate(json.loads(raw))
        result = restart_inspect(config) if mode == 'restart-inspect' else inspect(config) if mode == 'inspect' else config
        print(json.dumps(result, ensure_ascii=False))
        return
    if mode == 'restart-tick':
        restart_tick()
        return
    if mode not in ('tick', 'prepare', 'clear', 'resume') or os.geteuid() != 0:
        raise ValueError('非法调用或没有 root 权限')
    import signal
    def timeout(_signum, _frame):
        raise TimeoutError('等待 RTC 同步锁超时')
    signal.signal(signal.SIGALRM, timeout)
    # O_NOFOLLOW avoids following a pre-created lock symlink.
    fd = os.open('/run/fnos-shutdown-wake.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as lock:
        signal.alarm(15)
        fcntl.flock(lock, fcntl.LOCK_EX)
        signal.alarm(0)
        STATE.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
        meta = STATE.parent.lstat()
        if not stat.S_ISDIR(meta.st_mode) or meta.st_uid != 0 or meta.st_mode & 0o022:
            raise ValueError('RTC 状态目录必须为 root 所有且不可被其他用户写入')
        scheduler = Scheduler(Rtc())
        try:
            if mode == 'resume':
                scheduler.state['suspended'] = False
                scheduler.save()
                return
            if mode == 'clear':
                scheduler.state['suspended'] = True
                scheduler.release()
                scheduler.state.update(result='disabled', error=None)
                scheduler.save()
                return
            if scheduler.state.get('suspended'):
                raise ValueError('开机执行器已卸载或暂停，请重新部署')
            try:
                data_dir = anchored_data()
                config = validate(read_json(data_dir / 'wake.json', DEFAULT.copy()))
            except Exception:
                scheduler.release()
                raise
            scheduler.sync(config, preparing=mode == 'prepare')
        except Exception as exc:
            scheduler.state.update(result='error', error=str(exc))
            scheduler.record(str(exc))
            scheduler.save()
            raise


if __name__ == '__main__':
    try:
        main(sys.argv[1])
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
FNOS_WAKE_PY
)
    /usr/bin/python3 -I -c "$wake_source" "$1"
}
# END EMBEDDED WAKE RUNTIME

install_wake_service() {
    local mount_path service_tmp cron_tmp
    mount_path=$(/usr/bin/python3 -I -c 'import json,sys; print(json.dumps(sys.argv[1], ensure_ascii=False).replace("%", "%%"))' "$1") || return 1
    service_tmp=$(mktemp /etc/systemd/system/.fnos-wake.XXXXXX) || return 1
    cron_tmp=$(mktemp /etc/cron.d/.fnos-wake.XXXXXX) || { rm -f "$service_tmp"; return 1; }
    cat > "$service_tmp" <<EOF
[Unit]
Description=Prepare the next RTC wake alarm before shutdown
RequiresMountsFor=$mount_path
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStop=$INSTALLED_EXECUTOR --wake-prepare
TimeoutStopSec=25
[Install]
WantedBy=multi-user.target
EOF
    printf '* * * * * root %s --wake-tick\n' "$INSTALLED_EXECUTOR" > "$cron_tmp"
    chmod 644 "$service_tmp" "$cron_tmp" || return 1
    mv -f "$service_tmp" /etc/systemd/system/fnos-shutdown-wake.service || return 1
    mv -f "$cron_tmp" /etc/cron.d/fnos-shutdown-wake || return 1
    wake_runtime resume || return 1
    systemctl daemon-reload && systemctl enable --now fnos-shutdown-wake.service || return 1
    # A disabled schedule needs no RTC hardware. A failed enabled schedule remains visible in status.
    wake_runtime tick || printf '开机计划尚未应用，请在开机计划页检查检测结果\n' >&2
}

install_restart_service() {
    local cron_tmp
    cron_tmp=$(mktemp /etc/cron.d/.fnos-restart.XXXXXX) || return 1
    printf '* * * * * root %s --restart-tick\n' "$INSTALLED_EXECUTOR" > "$cron_tmp" || { rm -f "$cron_tmp"; return 1; }
    chmod 644 "$cron_tmp" || { rm -f "$cron_tmp"; return 1; }
    mv -f "$cron_tmp" "$RESTART_CRON_FILE" || { rm -f "$cron_tmp"; return 1; }
    wake_runtime restart-tick || printf '定时重启尚未应用，请在定时重启页检查执行状态\n' >&2
}

# ================================================================
# 命令行（§4.1）
# ================================================================

case "${1:-}" in
    --wake-inspect|--wake-validate|--wake-tick|--wake-prepare|--wake-clear)
        [ "$#" -eq 1 ] || { usage; exit 3; }
        wake_runtime "${1#--wake-}" ;;
    --restart-inspect|--restart-validate|--restart-tick)
        [ "$#" -eq 1 ] || { usage; exit 3; }
        wake_runtime "restart-${1#--restart-}" ;;
    "")
        [ "$#" -eq 0 ] || { usage; exit 3; }
        main ;;
    --version)
        [ "$#" -eq 1 ] || { usage; exit 3; }
        # 零副作用：不取锁、不读写任何文件、不检查系统
        printf '%s\n' "$SCRIPT_VERSION"
        exit 0 ;;
    --dry-run)
        [ "$#" -eq 1 ] || { usage; exit 3; }
        dry_run ;;
    --clear-logs)
        [ "$#" -eq 1 ] || { usage; exit 3; }
        privileged_clear_logs ;;
    --privileged-dry-run)
        [ "$#" -eq 1 ] || { usage; exit 3; }
        privileged_dry_run ;;
    --verify)
        [ "$#" -eq 1 ] || { usage; exit 3; }
        verify ;;
    --install)
        [ "$#" -eq 2 ] || { usage; exit 3; }
        install_executor "$2" ;;
    --verify-installation)
        [ "$#" -eq 1 ] || { usage; exit 3; }
        verify_installation ;;
    --uninstall)
        [ "$#" -eq 1 ] || { usage; exit 3; }
        uninstall_executor ;;
    *)
        usage
        exit 3 ;;
esac
