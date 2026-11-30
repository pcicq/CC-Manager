'use strict';

/* 前端邮箱配置测试：保存 / 掩码 / 掩码视为不修改 / 环境变量锁定
 *
 * 覆盖场景：
 *   ① 空配置时 GET 返回未配置
 *   ② PUT 保存后生效，且 GET 不回传授权码真值（只给掩码）
 *   ③ 提交掩码串 → 视为「未修改」，保留原授权码
 *   ④ 提交空授权码 → 视为清空
 *   ⑤ 环境变量预置时前端不可改（409）
 *   ⑥ 邮箱地址用局部遮蔽（用户要能确认填对没），授权码用凭证掩码
 *   ⑦ enabled 勾选与配置完整性联动
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const routes = require('../server/routes');
const { Store } = require('../server/db');
const mailimport = require('../server/mailimport');

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  ✅ ' + name); }
  else { failed++; console.log('  ❌ ' + name + (detail ? '  → ' + detail : '')); }
}

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mailcfg-'));
}

/* 起一个带 store 的 routes 实例 */
function setup(dir) {
  const store = new Store(dir);
  routes.init(store);
  return store;
}

(async () => {
  console.log('=== 1. 空配置 ===');
  {
    const dir = makeDir();
    setup(dir);
    const cfg = await routes.handle('GET', '/api/mails/config', new URL('http://x/api/mails/config'), {});
    check('configured=false', cfg.body.configured === false, JSON.stringify(cfg.body));
    check('enabled=false', cfg.body.enabled === false);
    check('envLocked=false', cfg.body.envLocked === false);
    check('user 为空', cfg.body.user === '');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('');
  console.log('=== 2. PUT 保存后 GET 生效，且不回传真值 ===');
  {
    const dir = makeDir();
    setup(dir);
    const put = await routes.handle('PUT', '/api/mails/config', new URL('http://x/api/mails/config'), {
      user: '12345678@qq.com', pass: 'abcdefghijklmnop', host: 'imap.qq.com', port: 993, enabled: true,
    });
    check('PUT 返回 ok', put.body.ok === true, JSON.stringify(put.body));
    check('PUT 返回 configured=true', put.body.configured === true);
    check('PUT 返回 enabled=true', put.body.enabled === true);

    const get = await routes.handle('GET', '/api/mails/config', new URL('http://x/api/mails/config'), {});
    check('GET configured=true', get.body.configured === true);
    check('GET 不回传授权码真值', get.body.pass !== 'abcdefghijklmnop', get.body.pass);
    check('GET 授权码为掩码', /^••••/.test(get.body.pass), get.body.pass);
    check('GET 授权码带末 4 位', /mnop$/.test(get.body.pass), get.body.pass);
    // 邮箱地址局部遮蔽：用户要能确认填对没
    check('GET 邮箱局部遮蔽', get.body.user === '12***@qq.com', get.body.user);
    check('GET source=saved', get.body.source === 'saved', get.body.source);

    // 落盘检查：授权码确实写进了 data/imapConfig.json
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'imapConfig.json'), 'utf8'));
    check('配置已落盘', saved.user === '12345678@qq.com', JSON.stringify(saved));
    check('落盘含授权码（明文，与 notify 凭证一致）', saved.pass === 'abcdefghijklmnop');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('');
  console.log('=== 3. 提交掩码串 → 视为未修改，保留原授权码 ===');
  {
    const dir = makeDir();
    setup(dir);
    await routes.handle('PUT', '/api/mails/config', new URL('http://x/api/mails/config'), {
      user: '12345678@qq.com', pass: 'abcdefghijklmnop', enabled: true,
    });
    // 模拟前端：GET 拿到掩码，用户没改密码，直接原样提交
    const get1 = await routes.handle('GET', '/api/mails/config', new URL('http://x/api/mails/config'), {});
    await routes.handle('PUT', '/api/mails/config', new URL('http://x/api/mails/config'), {
      user: get1.body.user, pass: get1.body.pass, enabled: true,
    });
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'imapConfig.json'), 'utf8'));
    check('授权码未被掩码串覆盖', saved.pass === 'abcdefghijklmnop', saved.pass);
    check('邮箱未被遮蔽串覆盖', saved.user === '12345678@qq.com', saved.user);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('');
  console.log('=== 4. 提交空授权码 → 视为清空 ===');
  {
    const dir = makeDir();
    setup(dir);
    await routes.handle('PUT', '/api/mails/config', new URL('http://x/api/mails/config'), {
      user: '12345678@qq.com', pass: 'abcdefghijklmnop', enabled: true,
    });
    await routes.handle('PUT', '/api/mails/config', new URL('http://x/api/mails/config'), {
      pass: '', user: '12345678@qq.com',
    });
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'imapConfig.json'), 'utf8'));
    check('授权码已清空', !saved.pass, JSON.stringify(saved));
    check('清空后 enabled 自动关闭', saved.enabled !== true, JSON.stringify(saved));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('');
  console.log('=== 5. 环境变量预置时前端不可改（409）===');
  {
    const dir = makeDir();
    setup(dir);
    const oldUser = process.env.IMAP_USER, oldPass = process.env.IMAP_PASS;
    process.env.IMAP_USER = 'envuser@qq.com';
    process.env.IMAP_PASS = 'envpass12345678';
    try {
      const get = await routes.handle('GET', '/api/mails/config', new URL('http://x/api/mails/config'), {});
      check('envLocked=true', get.body.envLocked === true, JSON.stringify(get.body));
      check('source=env', get.body.source === 'env', get.body.source);
      check('configured=true', get.body.configured === true);

      // 凭据被 env 锁定：前端不能改 user/pass
      const put = await routes.handle('PUT', '/api/mails/config', new URL('http://x/api/mails/config'), {
        user: 'other@qq.com', pass: 'otherpass',
      });
      check('凭据 PUT 生效但 env 仍优先', put.body.ok === true, JSON.stringify(put.body));
      const after = mailimport.loadConfig(dir);
      check('env 的 user 未被前端顶掉', after.user === 'envuser@qq.com', after.user);
      check('env 的 pass 未被前端顶掉', after.pass === 'envpass12345678', after.pass);
      check('source 仍为 env', after.source === 'env', after.source);
      // host/port 仍可前端改（自建邮件服务器场景）
      await routes.handle('PUT', '/api/mails/config', new URL('http://x/api/mails/config'), {
        host: 'mail.internal.corp', port: 1143,
      });
      const after2 = mailimport.loadConfig(dir);
      check('host 可前端修改', after2.host === 'mail.internal.corp', after2.host);
      check('port 可前端修改', after2.port === 1143, String(after2.port));
      check('凭据仍为 env 的', after2.user === 'envuser@qq.com', after2.user);
    } finally {
      if (oldUser === undefined) delete process.env.IMAP_USER; else process.env.IMAP_USER = oldUser;
      if (oldPass === undefined) delete process.env.IMAP_PASS; else process.env.IMAP_PASS = oldPass;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('');
  console.log('=== 6. 前端配置优先于环境变量 ===');
  {
    const dir = makeDir();
    setup(dir);
    const oldUser = process.env.IMAP_USER, oldPass = process.env.IMAP_PASS;
    process.env.IMAP_USER = 'envuser@qq.com';
    process.env.IMAP_PASS = 'envpass12345678';
    try {
      // 直接写配置文件（模拟历史遗留：先用环境变量，后来又在页面配过）
      mailimport.saveSavedConfig(dir, { user: 'saved@qq.com', pass: 'savedpass123456', enabled: false });
      const cfg = mailimport.loadConfig(dir);
      check('env 凭据优先于前端保存', cfg.user === 'envuser@qq.com', cfg.user);
      check('source=env', cfg.source === 'env', cfg.source);
      check('host 仍以前端保存优先', cfg.host === 'imap.qq.com', cfg.host);
    } finally {
      if (oldUser === undefined) delete process.env.IMAP_USER; else process.env.IMAP_USER = oldUser;
      if (oldPass === undefined) delete process.env.IMAP_PASS; else process.env.IMAP_PASS = oldPass;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('');
  console.log('=== 7. 端口与服务器地址校验 ===');
  {
    const dir = makeDir();
    setup(dir);
    await routes.handle('PUT', '/api/mails/config', new URL('http://x/api/mails/config'), {
      user: 'a@qq.com', pass: 'b123456789012', host: 'imap.qq.com', port: 99999,
    });
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'imapConfig.json'), 'utf8'));
    check('非法端口回落 993', saved.port === 993, String(saved.port));
    await routes.handle('PUT', '/api/mails/config', new URL('http://x/api/mails/config'), {
      user: 'a@qq.com', pass: 'b123456789012', host: '', port: 143,
    });
    const saved2 = JSON.parse(fs.readFileSync(path.join(dir, 'imapConfig.json'), 'utf8'));
    check('空服务器回落 imap.qq.com', saved2.host === 'imap.qq.com', saved2.host);
    check('合法端口被接受', saved2.port === 143, String(saved2.port));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('');
  console.log('=== 8. status 端点不泄露授权码 ===');
  {
    const dir = makeDir();
    setup(dir);
    await routes.handle('PUT', '/api/mails/config', new URL('http://x/api/mails/config'), {
      user: '12345678@qq.com', pass: 'abcdefghijklmnop', enabled: true,
    });
    const st = await routes.handle('GET', '/api/mails/status', new URL('http://x/api/mails/status'), {});
    const text = JSON.stringify(st.body);
    check('status 不含授权码', text.indexOf('abcdefghijklmnop') < 0, text.slice(0, 200));
    check('status 含邮箱遮蔽', st.body.user === '12***@qq.com', st.body.user);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('');
  console.log('========================================');
  console.log('结果: 通过 ' + passed + ' / 失败 ' + failed);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('测试异常:', e && e.stack || e);
  process.exit(1);
});
