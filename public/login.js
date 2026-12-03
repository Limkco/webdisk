    document.addEventListener('DOMContentLoaded', () => {
      const form = document.getElementById('loginForm');
      // 获取表单中的提交按钮
      const submitBtn = form.querySelector('button[type="submit"]');

      // 注册成功后跳转回来时给出提示
      if (new URLSearchParams(window.location.search).get('registered') === 'true') {
        const notice = document.getElementById('notice');
        notice.textContent = '注册成功，请使用新账号登录。';
        notice.style.display = 'block';
      }

      // 通用的回车键处理函数
      const handleEnter = (event) => {
        // 检测是否按下了回车键 (Enter)
        if (event.key === 'Enter') {
          event.preventDefault(); // 阻止默认的换行或重复提交行为
          // 模拟点击登录按钮
          // 这样做的好处是会触发浏览器自带的 required 表单验证
          // 如果输入框为空，浏览器会提示用户填写，而不是直接提交空数据
          submitBtn.click();
        }
      };
      
      // 为页面内所有的输入框 (用户名、密码、复选框) 添加监听
      // 这样无论焦点在哪里，按回车都能触发登录
      const inputs = form.querySelectorAll('input');
      inputs.forEach(input => {
        input.addEventListener('keydown', handleEnter);
      });
    });
