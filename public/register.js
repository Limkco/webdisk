    const form = document.getElementById('registerForm');
    const errorMessage = document.getElementById('errorMessage');
    const submitBtn = document.getElementById('submitBtn');

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        errorMessage.textContent = '';

        const password = document.getElementById('password').value;
        const confirm = document.getElementById('confirm_password').value;
        if (password !== confirm) {
            errorMessage.textContent = '两次输入的密码不一致！';
            return;
        }

        submitBtn.disabled = true;
        submitBtn.textContent = '注册中...';
        try {
            await axios.post('/register', new URLSearchParams({
                username: document.getElementById('username').value.trim(),
                password,
                inviteCode: document.getElementById('inviteCode').value.trim()
            }));
            window.location.href = '/login?registered=true';
        } catch (err) {
            const data = err.response?.data;
            errorMessage.textContent = typeof data === 'string' && data
                ? data
                : (data?.message || err.message || '注册失败');
            submitBtn.disabled = false;
            submitBtn.textContent = '立即注册';
        }
    });
