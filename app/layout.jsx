import './globals.css';

export const metadata = {
  title: '小红书任务控制台',
  description: '管理小红书定时任务，查看执行进度。',
};

export default function RootLayout({ children }) {
  return <html lang="zh-CN"><body>{children}</body></html>;
}
