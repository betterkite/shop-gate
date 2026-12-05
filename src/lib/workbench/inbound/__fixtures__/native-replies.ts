// Synthetic provider payloads. Endpoint strings are asserted independently of adapter construction.
export const fixtureSecret = 'inbound-native-fixture';
export const nativeReplyFixtures = {
  feishu: {
    tokenUrl: 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
    tokenRequest: { app_id: 'cli_fixture', app_secret: fixtureSecret },
    tokenResponse: { code: 0, msg: 'ok', expire: 7200, tenant_access_token: 'fixture-feishu-access' },
    sendUrl: 'https://open.feishu.cn/open-apis/im/v1/messages/om_fixture/reply',
    sendResponse: {
      code: 0,
      msg: 'success',
      data: { message_id: 'om_fixture_answer', chat_id: 'oc_fixture' },
    },
  },
  wxwork: {
    tokenUrl: 'https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=wwFixture&corpsecret=' + fixtureSecret,
    tokenResponse: { errcode: 0, errmsg: 'ok', expires_in: 7200, access_token: 'fixture-wxwork-access' },
    sendUrl: 'https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=fixture-wxwork-access',
    sendResponse: { errcode: 0, errmsg: 'ok', msgid: 'fixture_wx_reply', invaliduser: '' },
  },
};
