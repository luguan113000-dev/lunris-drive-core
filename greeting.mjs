export function isStandaloneGreeting(message) {
  return /^(?:你好(?:啊|呀)?|您好|嗨|哈喽|早安|早上好|晚上好|在吗|hi|hello|hey)[\s。！!？?~～]*$/iu.test(String(message).trim())
}
