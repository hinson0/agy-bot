import { check, string } from '../store/files.mjs'

const bounds = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]]
const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function field(expression, index) {
  const [min, max] = bounds[index]
  const values = new Set()
  for (const part of expression.split(',')) {
    const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part)
    check(match, 'Cron 字段格式错误')
    const [, first, last, stepText] = match
    const star = first === '*'
    check(!(star && last) && (!stepText || star || last), 'Cron 范围或步长格式错误')
    const start = star ? min : Number(first)
    const end = star ? max : Number(last ?? first)
    const step = Number(stepText ?? 1)
    check(start >= min && end <= max && start <= end && step >= 1 && step <= max - min + 1, 'Cron 数值超出范围')
    for (let n = start; n <= end; n += step) values.add(index === 4 && n === 7 ? 0 : n)
  }
  return values
}

export function parseCron(expression, timezone = 'Asia/Shanghai') {
  const parts = string(expression, true).trim().split(/\s+/)
  if (parts[0].startsWith('CRON_TZ=')) timezone = parts.shift().slice(8)
  check(parts.length === 5, 'Cron 必须包含分、时、日、月、星期五段，最短间隔为一分钟')
  const [minutes, hours, dates, months, weekdays] = parts.map(field)
  let format
  try {
    if (!timezone || /^[+-]/.test(timezone)) throw new RangeError()
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, hourCycle: 'h23', hour: 'numeric', minute: 'numeric',
      month: 'numeric', day: 'numeric', weekday: 'short'
    })
  } catch {
    check(false, '请使用有效的 IANA 时区')
  }
  return {
    timezone,
    matches(date) {
      const local = Object.fromEntries(format.formatToParts(date).map(({ type, value }) => [type, value]))
      if (!minutes.has(+local.minute) || !hours.has(+local.hour) || !months.has(+local.month)) return false
      const dom = dates.has(+local.day)
      const dow = weekdays.has(days.indexOf(local.weekday))
      // 标准 Cron 中，月内日期与星期同时受限时，两者命中其一即可。
      return parts[2].startsWith('*') || parts[4].startsWith('*') ? dom && dow : dom || dow
    }
  }
}
