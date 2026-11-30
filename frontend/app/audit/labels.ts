export const auditActionLabels = new Map([
  ['auth.login', '登录'],
  ['auth.logout', '退出登录'],
  ['auth.refresh', '刷新登录会话'],
  ['auth.initial_password_changed', '修改初始密码'],
  ['auth.sessions.revoke', '撤销登录会话'],
  ['scan.created', '提交扫码'],
  ['scan.deduplicated', '识别重复扫码'],
  ['scan.cancel', '取消扫码发送'],
  ['scan.action.conflict', '扫码动作冲突'],
  ['scan.action_code.denied', '拒绝扫码动作码'],
  ['scan.idempotency_key.denied', '拒绝扫码请求标识'],
  ['scan.unmapped', '扫码未匹配人员'],
  ['scan.export', '导出扫码记录'],
  ['mail.send', '发送邮件'],
  ['mail.delivery.unknown', '邮件投递结果未知'],
  ['mail.recipient.denied', '拒绝向收件人发信'],
  ['mail.rate.deferred', '因频率限制延迟发信'],
  ['mail.retry.scheduled', '安排邮件重试'],
  ['mail.retry.exhausted', '邮件重试次数用尽'],
  ['mail.export', '导出邮件记录'],
  ['user.operator.created', '创建操作员'],
  ['user.operator.updated', '更新操作员'],
  ['user.operator.enabled', '启用操作员'],
  ['user.operator.disabled', '停用操作员'],
  ['user.operator.password_reset', '重置操作员密码'],
  ['operator_location_assignment.set', '设置操作员地点权限'],
  ['operator_location_assignment.revoked', '撤销操作员地点权限'],
  ['location.create', '创建地点'],
  ['location.updated', '更新地点'],
  ['location.reactivated', '启用地点'],
  ['location.deactivated', '停用地点'],
  ['location.code_generation_failed', '生成地点编号失败'],
  ['location.deletion_scheduled', '安排删除地点'],
  ['location.restored', '恢复地点'],
  ['location.restore_expired', '地点恢复期限已过'],
  ['location.purged', '清理地点'],
  ['person_mapping.created', '添加人员'],
  ['person_mapping.updated', '更新人员'],
  ['person_mapping.reactivated', '启用人员'],
  ['person_mapping.deactivated', '停用人员'],
  ['person_mapping.code_generation_failed', '生成人员编号失败'],
  ['person_mapping.deletion_scheduled', '安排删除人员'],
  ['person_mapping.restored', '恢复人员'],
  ['person_mapping.restore_expired', '人员恢复期限已过'],
  ['person_mapping.purged', '清理人员'],
  ['authorization.denied', '权限检查拒绝'],
  ['authorization.location.denied', '拒绝访问地点'],
  ['authorization.mail_job.denied', '拒绝访问邮件任务'],
  ['authorization.user_management.denied', '拒绝管理用户'],
  ['authorization.operator_location_assignment.denied', '拒绝管理操作员地点权限'],
  ['subscription.scan.denied', '订阅限制扫码'],
  ['subscription.mail_send.denied', '订阅限制发信'],
  ['resource.mail_send.denied', '资源状态限制发信'],
  ['audit.query', '查看操作记录'],
  ['audit.export', '导出操作记录'],
]);

// The audit API matches codes by substring, so these codes share a filter and label.
const auditActionAliases = new Map([
  ['mail.send.failed', 'mail.send'],
  ['location.created', 'location.create'],
]);

export function auditActionLabel(action: string) {
  const code = action.toLowerCase();
  return auditActionLabels.get(auditActionAliases.get(code) ?? code) ?? `未知操作（${action}）`;
}

export const auditResultLabels = new Map([
  ['success', '成功'],
  ['failure', '失败'],
  ['denied', '已拒绝'],
]);
