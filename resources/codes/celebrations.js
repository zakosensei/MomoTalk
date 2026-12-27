/* ==================================================================
 * MomoTalk 节日 / 生日庆祝（resources/codes/celebrations.js）
 * ------------------------------------------------------------------
 * 节日数据来自 resources/datas/holidays.json：
 *   节日名 name + 月 month + 日 day + 祝福 blessings（4~7 句，每次随机选一句）
 *   农历节日额外带 "calendar": "lunar"；清明带 "qingming": true；
 *   除夕带 "eve": true（判断明天是否为农历正月初一）。
 * 本文件只负责「今天是什么节日、今天是谁的生日」的纯逻辑；
 * 弹窗展示与「一天只弹一次」的本地记录由 index.html 完成。
 * ================================================================== */
(function () {
    'use strict';

    var DEFAULT_HOLIDAYS_URL = './resources/datas/holidays.json';
    var holidayList = [];
    var holidayPromise = null;

    var BIRTHDAY_BLESSINGS = [
        '今天的主角是{name}，愿新的一岁被喜欢的事和温柔的人包围！',
        '愿新的一岁想做的事都做成，想见的人都在身边。',
        '生日快乐！愿这一岁比上一岁更闪闪发光。',
        '愿新的一岁少一点辛苦，多一点被偏爱的运气。',
        '又长大一岁啦，愿所有的美好都如期而至。',
        '祝新的一岁平安顺遂，每天都有一点值得开心的小事。'
    ];

    function pad2(n) {
        n = Number(n) || 0;
        return (n < 10 ? '0' : '') + n;
    }

    function dateKey(date) {
        return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
    }

    /** 取农历月/日；闰月返回 null（节日只看正月的月份）。 */
    function lunarMonthDay(date) {
        try {
            var fmt = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', { month: 'numeric', day: 'numeric' });
            var parts = fmt.formatToParts(date);
            var month = null, day = null;
            for (var i = 0; i < parts.length; i++) {
                if (parts[i].type === 'month') month = String(parts[i].value || '');
                if (parts[i].type === 'day') day = String(parts[i].value || '');
            }
            if (!month || !day) return null;
            if (month.indexOf('闰') >= 0 || month.indexOf('閏') >= 0) return null;
            var m = parseInt(month, 10);
            var d = parseInt(day, 10);
            if (!Number.isFinite(m) || !Number.isFinite(d)) return null;
            return { month: m, day: d };
        } catch (e) {
            return null;
        }
    }

    /** 清明落在 4 月 4 / 5 / 6 日，按常用公式计算（2000~2099）。 */
    function qingmingDay(year) {
        if (year >= 2000 && year <= 2099) {
            var y = year % 100;
            return Math.floor(y * 0.2422 + 4.81) - Math.floor(y / 4);
        }
        return 4;
    }

    function normalizeHoliday(raw) {
        if (!raw || typeof raw !== 'object') return null;
        var name = String(raw.name == null ? '' : raw.name).trim();
        var month = Number(raw.month);
        var day = Number(raw.day);
        if (!name || !Number.isFinite(month) || !Number.isFinite(day)) return null;
        var list = Array.isArray(raw.blessings)
            ? raw.blessings.map(function (x) { return String(x == null ? '' : x).trim(); }).filter(Boolean)
            : [];
        return {
            name: name,
            month: month,
            day: day,
            calendar: raw.calendar === 'lunar' ? 'lunar' : 'solar',
            qingming: !!raw.qingming,
            eve: !!raw.eve,
            blessings: list
        };
    }

    /** 加载 holidays.json（可重复调用，只请求一次；失败时返回空列表）。 */
    function loadHolidays(url) {
        if (holidayPromise) return holidayPromise;
        var src = url || DEFAULT_HOLIDAYS_URL;
        try {
            holidayPromise = fetch(src, { cache: 'no-store' })
                .then(function (res) {
                    if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : 0));
                    return res.json();
                })
                .then(function (data) {
                    var arr = Array.isArray(data) ? data : (data && Array.isArray(data.holidays) ? data.holidays : []);
                    holidayList = arr.map(normalizeHoliday).filter(Boolean);
                    return holidayList.slice();
                })
                .catch(function (err) {
                    console.error('读取 holidays.json 失败：', err);
                    holidayList = [];
                    return [];
                });
        } catch (e) {
            holidayPromise = Promise.resolve([]);
        }
        return holidayPromise;
    }

    function getHolidays() {
        return holidayList.slice();
    }

    function matchesHoliday(h, date) {
        if (!h) return false;
        var d = date || new Date();
        var m = d.getMonth() + 1;
        var day = d.getDate();
        if (h.eve) {
            // 除夕：明天是农历正月初一
            var next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
            var nextLunar = lunarMonthDay(next);
            return !!(nextLunar && nextLunar.month === 1 && nextLunar.day === 1);
        }
        if (h.calendar === 'lunar') {
            var lunar = lunarMonthDay(d);
            return !!(lunar && lunar.month === Number(h.month) && lunar.day === Number(h.day));
        }
        if (h.qingming) return m === 4 && day === qingmingDay(d.getFullYear());
        return m === Number(h.month) && day === Number(h.day);
    }

    /**
     * 今天是什么节日（数据来自 holidays.json）。
     * 返回 { name, blessing } 或 null；祝福从该节日的 4~7 句祝福里随机选一句。
     */
    function getHolidayFor(date, holidays) {
        var d = date || new Date();
        var list = Array.isArray(holidays) ? holidays : holidayList;
        for (var i = 0; i < list.length; i++) {
            var h = list[i];
            if (!matchesHoliday(h, d)) continue;
            var blessings = h.blessings || [];
            var blessing = blessings.length
                ? blessings[Math.floor(Math.random() * blessings.length)]
                : '愿老师今天也开开心心！';
            return { name: h.name, blessing: blessing };
        }
        return null;
    }

    /**
     * 今天过生日的致谢名单（running_datas.json 的 about.credits[].birthday）。
     * 返回 [{ name, age, text, blessing }]；age 按「今年年份 - 出生年份」计算。
     */
    function getBirthdaysFor(date, credits) {
        var d = date || new Date();
        var out = [];
        var list = Array.isArray(credits) ? credits : [];
        list.forEach(function (person) {
            if (!person || typeof person !== 'object') return;
            var b = person.birthday;
            if (!b || typeof b !== 'object') return;
            var m = Number(b.month);
            var day = Number(b.day);
            if (m !== d.getMonth() + 1 || day !== d.getDate()) return;
            var name = String(person.name || '').trim();
            if (!name) return;
            var year = Number(b.year);
            var age = Number.isFinite(year) && year > 0 ? (d.getFullYear() - year) : 0;
            var ageText = age > 0 ? (age + '岁 ') : '';
            var blessing = BIRTHDAY_BLESSINGS[Math.floor(Math.random() * BIRTHDAY_BLESSINGS.length)]
                .replace('{name}', name);
            out.push({
                name: name,
                age: age,
                text: '祝' + name + ' ' + ageText + '生日快乐！',
                blessing: blessing
            });
        });
        return out;
    }

    /** 一次性取今天的全部庆祝项：{ holiday, birthdays } */
    function getTodayCelebrations(date, credits, holidays) {
        var d = date || new Date();
        return {
            holiday: getHolidayFor(d, holidays),
            birthdays: getBirthdaysFor(d, credits)
        };
    }

    window.MomoCelebrations = {
        loadHolidays: loadHolidays,
        getHolidays: getHolidays,
        getHolidayFor: getHolidayFor,
        getBirthdaysFor: getBirthdaysFor,
        getTodayCelebrations: getTodayCelebrations,
        dateKey: dateKey,
        qingmingDay: qingmingDay,
        lunarMonthDay: lunarMonthDay
    };
})();
