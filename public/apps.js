        function app() {
            return {
                // State
                currentSong: {
                    title: 'Tidak ada lagu',
                    artist: 'Tidak diketahui',
                    duration: 0,
                    timestamp: 0,
                    confidence: 0,
                    isPlaying: false
                },
                activeRequest: null,
                queue: [],
                waitingRequests: [],
                history: [],
                stats: {
                    queueLength: 0,
                    totalSongs: 0,
                    totalTime: 0
                },
                lockRemaining: 0,
                lockProgress: 0,
                lockInfo: {
                    originalLock: 0,
                    basedOnSongDuration: 0
                },
                randomQueueEnabled: false,
                randomQueue: {
                    enabled: false,
                    mode: 'fifo',
                    poolSize: 20,
                    description: 'Antrean diputar sesuai urutan.',
                    shortLabel: 'FIFO'
                },
                queueLimit: 200,
                priorityCount: 0,
                priorityLimit: 5,
                accountQuota: null,
                priorityCredit: null,
                requestSchedule: null,
                geminiNormalizationEnabled: false,
                showAddRequestModal: false,
                newRequest: {
                    title: '',
                    artist: ''
                },
                priorityRequest: false,
                showTitleError: false,
                showArtistError: false,
                titleError: '',
                artistError: '',
                isConnected: false,
                isLoading: false,
                isDataLoading: true,
                hasLoadedData: false,
                dataError: '',
                isRefreshing: false,
                showSettings: false,
                isPageVisible: true,
                isPollingData: false,
                
                // Admin State
                isAdmin: false,
                adminRole: null,
                adminToken: null,
                adminSessionExpires: null,
                account: null,
                showAuthModal: false,
                authMode: 'login',
                authForm: { name: '', division: '', username: '', password: '' },
                showAuthPassword: false,
                authError: '',
                isSubmittingAuth: false,
                resumeAddAfterLogin: false,
                showPasswordManagementModal: false,
                passwordManagementRole: 'super',
                passwordManagementUsername: '',
                passwordManagementAccounts: null,
                passwordManagementValue: '',
                passwordManagementConfirm: '',
                showManagedPassword: false,
                showManagedPasswordConfirm: false,
                passwordManagementError: '',
                passwordAccountsError: '',
                isLoadingManagedAccounts: false,
                isSavingManagedPassword: false,
                showRequestScheduleModal: false,
                requestScheduleForm: { enabled: false, startTime: '', endTime: '' },
                requestScheduleError: '',
                isSavingRequestSchedule: false,
                
                // Toast
                toast: {
                    show: false,
                    message: '',
                    type: 'info'
                },
                toastTimeoutId: null,
                
                // Initialize
                async init() {
                    this.isPageVisible = !document.hidden;

                    document.addEventListener('visibilitychange', async () => {
                        this.isPageVisible = !document.hidden;
                        if (this.isPageVisible) {
                            await this.loadData();
                            await this.loadServerFeatures();
                        }
                    });

                    // Inisialisasi event listener untuk toast dari service worker
                    document.addEventListener('show-toast', (event) => {
                        this.showToast(event.detail.message, event.detail.type);
                    });
                    
                    // Cek admin session dari localStorage
                    const savedToken = localStorage.getItem('adminToken');
                    const savedExpires = localStorage.getItem('adminExpires');
                    const savedRole = localStorage.getItem('adminRole');
                    const parsedExpires = Number.parseInt(savedExpires || '', 10);
                    
                    if (savedToken && Number.isFinite(parsedExpires) && Date.now() < parsedExpires) {
                        this.adminToken = savedToken;
                        this.adminRole = savedRole;
                        this.adminSessionExpires = parsedExpires;
                        await this.checkSession();
                    } else if (savedToken || savedExpires || savedRole) {
                        this.clearAdminSession();
                    }
                    
                    await this.loadData();
                    
                    await this.loadServerFeatures();
                    
                    // Auto refresh data every 3 seconds
                    setInterval(async () => {
                        if (!this.isPageVisible) return;
                        await this.loadData();
                    }, 3000);
                    
                    // Update lock progress every second
                    setInterval(() => {
                        this.updateLockProgress();
                    }, 1000);
                    
                    // Cek admin session setiap menit
                    setInterval(() => {
                        if (this.adminToken && this.isPageVisible) {
                            this.checkSession();
                        }
                    }, 60000);
                    
                    // Refresh status fitur server setiap 2 menit
                    setInterval(async () => {
                        if (!this.isPageVisible) return;
                        await this.loadServerFeatures();
                    }, 120000);
                },

                getAdminHeaders(includeJson = false) {
                    const headers = {};
                    if (includeJson) headers['Content-Type'] = 'application/json';
                    if (this.adminToken) {
                        headers['x-admin-token'] = this.adminToken;
                    }
                    return headers;
                },

                clearAdminSession(showExpiredToast = false) {
                    this.isAdmin = false;
                    this.adminToken = null;
                    this.adminRole = null;
                    this.adminSessionExpires = null;
                    this.account = null;
                    this.accountQuota = null;
                    this.priorityCredit = null;
                    this.priorityRequest = false;
                    this.waitingRequests = [];
                    this.queue = this.queue.map(({ requester, isOwnRequest, ...request }) => ({
                        ...request,
                        requester: requester ? { name: requester.name, division: requester.division } : null
                    }));
                    this.activeRequest = null;
                    this.showAddRequestModal = false;
                    this.showRequestScheduleModal = false;
                    this.resetPasswordManagementForm();

                    localStorage.removeItem('adminToken');
                    localStorage.removeItem('adminRole');
                    localStorage.removeItem('adminExpires');

                    if (showExpiredToast) {
                        this.showToast('Sesi berakhir. Silakan masuk kembali.', 'warning');
                    }
                },

                async readJsonSafe(response) {
                    try {
                        return await response.json();
                    } catch (_) {
                        return null;
                    }
                },

                getApiErrorCode(result) {
                    return result?.error?.code || null;
                },

                getApiErrorMessage(result, fallback = 'Terjadi masalah pada server') {
                    if (result?.error?.message) return result.error.message;
                    if (typeof result?.error === 'string' && result.error.trim()) return result.error;
                    return fallback;
                },

                shouldClearSessionOnError(result) {
                    const code = this.getApiErrorCode(result);
                    return code === 'LOGIN_REQUIRED' || code === 'ADMIN_REQUIRED' || code === 'ADMIN_SESSION_EXPIRED';
                },

                getRequestFailureMessage(apiResult, fallback = 'Terjadi masalah pada server') {
                    if (apiResult?.status === 0) {
                        return 'Server tidak terhubung';
                    }

                    const errorCode = this.getApiErrorCode(apiResult?.data);
                    if (errorCode === 'DUPLICATE_QUEUE_REQUEST') {
                        return 'Lagu sudah ada di antrean';
                    }
                    if (errorCode === 'SONG_ALREADY_PLAYING') {
                        return 'Lagu sedang diputar';
                    }
                    if (errorCode === 'SONG_COOLDOWN_ACTIVE') {
                        return 'Lagu baru diputar. Coba lagi dalam 10 menit';
                    }
                    if (errorCode === 'TITLE_ARTIST_SWAPPED') {
                        return this.getApiErrorMessage(apiResult?.data, 'Judul dan artis tertukar');
                    }
                    if (errorCode === 'QUEUE_FULL') {
                        const limit = apiResult?.data?.error?.meta?.queueLimit || this.queueLimit;
                        return `Antrean penuh. Maksimal ${limit} lagu`;
                    }
                    if (errorCode === 'ARTIST_QUEUE_LIMIT_REACHED') {
                        const limit = apiResult?.data?.error?.meta?.limit;
                        return limit ? `Maksimal ${limit} lagu dari artis yang sama` : 'Batas lagu artis tercapai';
                    }
                    if (errorCode === 'SUPER_ADMIN_REQUIRED') {
                        return 'Khusus Super Admin';
                    }
                    if (errorCode === 'REQUEST_NOT_FOUND') {
                        return 'Lagu tidak ditemukan';
                    }
                    if (errorCode === 'MOVE_DISABLED_IN_RANDOM_MODE') {
                        return 'Matikan mode acak untuk mengubah posisi';
                    }

                    return this.getApiErrorMessage(apiResult?.data, fallback);
                },

                handleApiFailure(apiResult, fallback) {
                    if (this.shouldClearSessionOnError(apiResult?.data)) {
                        this.clearAdminSession(true);
                    }
                    const requestSchedule = apiResult?.data?.error?.meta?.requestSchedule;
                    if (requestSchedule) this.requestSchedule = requestSchedule;
                    this.showToast(this.getRequestFailureMessage(apiResult, fallback), 'error');
                },

                async apiRequest(url, options = {}) {
                    try {
                        const response = await fetch(url, options);
                        const data = await this.readJsonSafe(response);
                        return {
                            ok: response.ok,
                            status: response.status,
                            data
                        };
                    } catch (_) {
                        return {
                            ok: false,
                            status: 0,
                            data: null
                        };
                    }
                },
                
                // Load all data
                async loadData() {
                    if (this.isPollingData) return;
                    this.isPollingData = true;
                    if (!this.hasLoadedData) this.isDataLoading = true;
                    try {
                        const token = this.adminToken;
                        const currentSchedule = this.requestSchedule;
                        const headers = this.getAdminHeaders();
                        
                        const [statusResult, queueResult] = await Promise.all([
                            this.apiRequest('/status', { headers }),
                            this.apiRequest('/queue-info', { headers })
                        ]);
                        
                        if (token !== this.adminToken) return;

                        this.isConnected = statusResult.ok;
                        this.dataError = statusResult.ok && queueResult.ok
                            ? ''
                            : 'Sebagian data gagal dimuat. Periksa koneksi server.';
                        
                        if (statusResult.ok) {
                            const statusData = statusResult.data || {};
                            this.currentSong = statusData.song || this.currentSong;
                            this.activeRequest = statusData.activeRequest || null;
                            const lockRemainingMs = Number(statusData.lockRemaining || 0);
                            this.lockRemaining = Math.round(lockRemainingMs / 1000);
                            this.lockInfo = statusData.lockInfo || this.lockInfo;
                            this.stats.totalSongs = statusData.stats?.totalSongsPlayed || 0;
                            this.stats.totalTime = statusData.stats?.totalPlayTime || 0;
                            this.queueLimit = statusData.queueLimit || 200;
                            this.randomQueueEnabled = Boolean(statusData.randomQueueEnabled);
                            this.randomQueue = statusData.randomQueue || this.randomQueue;
                        }
                        
                        if (queueResult.ok) {
                            const queueData = queueResult.data || {};
                            this.queue = Array.isArray(queueData.queue) ? queueData.queue : [];
                            this.waitingRequests = Array.isArray(queueData.waitingRequests) ? queueData.waitingRequests : [];
                            this.stats.queueLength = queueData.queueLength || 0;
                            this.priorityCount = queueData.priorityCount ?? 0;
                            this.priorityLimit = queueData.priorityLimit ?? 5;
                            this.accountQuota = queueData.accountQuota || null;
                            this.priorityCredit = queueData.priorityCredit || null;
                            if (this.requestSchedule === currentSchedule && queueData.requestSchedule) {
                                this.requestSchedule = queueData.requestSchedule;
                            }
                            if (this.priorityUnavailable) this.priorityRequest = false;
                            this.queueLimit = queueData.queueLimit || 200;
                            this.randomQueueEnabled = Boolean(queueData.randomQueueEnabled);
                            this.randomQueue = queueData.randomQueue || this.randomQueue;
                        }
                        
                    } catch (error) {
                        console.error('Error loading data:', error);
                        this.isConnected = false;
                        this.dataError = 'Data tidak dapat dimuat. Periksa koneksi server.';
                    } finally {
                        this.hasLoadedData = true;
                        this.isDataLoading = false;
                        this.isPollingData = false;
                    }
                },

                get isLoggedIn() {
                    return this.isAdmin || Boolean(this.account);
                },

                get ownRequests() {
                    return this.account ? [...this.queue.filter((item) => item.isOwnRequest), ...this.waitingRequests] : [];
                },

                get requestQuotaExhausted() {
                    return this.accountQuota?.remaining === 0;
                },

                get requestScheduleClosed() {
                    return Boolean(this.account && this.requestSchedule?.enabled && this.requestSchedule.isOpen === false);
                },

                get requestScheduleZone() {
                    const zone = this.requestSchedule?.timeZone || 'Asia/Jakarta';
                    return zone === 'Asia/Jakarta' ? 'WIB' : zone;
                },

                get requestScheduleLabel() {
                    if (!this.requestSchedule?.enabled) return '';
                    const { startTime, endTime } = this.requestSchedule;
                    const hours = `${startTime}–${endTime} ${this.requestScheduleZone}`;
                    return this.requestScheduleClosed ? `Request tutup. Jam buka ${hours}.` : `Jam request ${hours}.`;
                },

                get addRequestBlocked() {
                    return this.isLoading || this.requestQuotaExhausted || this.requestScheduleClosed;
                },

                get adminQueueFull() {
                    return this.isAdmin && this.queue.length >= this.queueLimit;
                },

                get priorityUnavailable() {
                    if (this.isAdmin && this.adminRole === 'super') return '';
                    if (this.priorityCount >= this.priorityLimit) return 'Slot prioritas penuh';
                    if (this.priorityCredit?.remaining === 0) return 'Kredit prioritas habis sampai pukul 00.00 WIB';
                    return '';
                },

                canPromoteRequest(item) {
                    return item.status !== 'waiting' && !item.isPriority && (this.isAdmin || item.isOwnRequest);
                },

                canRemoveRequest(item) {
                    return (this.isAdmin && this.adminRole === 'super') || Boolean(this.account && item.isOwnRequest);
                },

                requesterLabel(item) {
                    const requester = item.requester;
                    const name = requester?.name || (item.addedByAdmin ? 'Admin' : '');
                    if (!name) return 'Pemohon tidak tercatat';
                    return requester?.division ? `Diminta oleh ${name} · ${requester.division}` : `Diminta oleh ${name}`;
                },

                openAuthModal(mode = 'login', resumeAdd = false) {
                    this.resumeAddAfterLogin = resumeAdd;
                    this.showAuthModal = true;
                    this.setAuthMode(mode);
                },

                setAuthMode(mode) {
                    this.authMode = mode;
                    this.authError = '';
                    this.authForm.password = '';
                    this.showAuthPassword = false;
                    const focusRef = { login: 'authUsername', register: 'authName', super: 'authPassword' };
                    this.$nextTick(() => this.$refs[focusRef[mode]]?.focus());
                },

                closeAuthModal() {
                    if (!this.showAuthModal || this.isSubmittingAuth) return;
                    const trigger = this.resumeAddAfterLogin ? 'addRequestTrigger' : 'authTrigger';
                    this.showAuthModal = false;
                    this.resumeAddAfterLogin = false;
                    this.authForm = { name: '', division: '', username: '', password: '' };
                    this.showAuthPassword = false;
                    this.$nextTick(() => this.$refs[trigger]?.focus());
                },

                openPasswordManagementModal(role = 'super') {
                    if (!this.isAdmin || this.adminRole !== 'super') return;
                    this.passwordManagementRole = role;
                    this.showPasswordManagementModal = true;
                    this.$nextTick(() => {
                        const target = role === 'member' ? this.$refs.passwordManagementDialog : this.$refs.managedPasswordInput;
                        target?.focus();
                    });
                    if (role === 'member') return this.loadManagedAccounts();
                },

                closePasswordManagementModal() {
                    if (!this.showPasswordManagementModal || this.isSavingManagedPassword) return;
                    this.finishPasswordManagement();
                },

                finishPasswordManagement() {
                    const trigger = this.passwordManagementRole === 'member' ? 'memberPasswordResetTrigger' : 'passwordManagementTrigger';
                    this.resetPasswordManagementForm();
                    this.$nextTick(() => this.$refs[trigger]?.focus());
                },

                resetPasswordManagementForm() {
                    this.showPasswordManagementModal = false;
                    this.passwordManagementRole = 'super';
                    this.passwordManagementUsername = '';
                    this.passwordManagementAccounts = null;
                    this.passwordAccountsError = '';
                    this.clearManagedPasswordFields();
                },

                clearManagedPasswordFields() {
                    this.passwordManagementValue = '';
                    this.passwordManagementConfirm = '';
                    this.showManagedPassword = false;
                    this.showManagedPasswordConfirm = false;
                    this.passwordManagementError = '';
                },

                get passwordManagementBlocked() {
                    return this.isSavingManagedPassword || (this.passwordManagementRole === 'member' && !this.passwordManagementUsername);
                },

                async loadManagedAccounts() {
                    if (this.isLoadingManagedAccounts) return;
                    this.isLoadingManagedAccounts = true;
                    this.passwordManagementAccounts = null;
                    this.passwordAccountsError = '';
                    const token = this.adminToken;
                    try {
                        const result = await this.apiRequest('/admin/members', { headers: this.getAdminHeaders() });
                        if (token !== this.adminToken || !this.showPasswordManagementModal) return;
                        if (result.ok) {
                            this.passwordManagementAccounts = result.data.members;
                        } else if (this.shouldClearSessionOnError(result.data)) {
                            this.clearAdminSession(true);
                        } else {
                            this.passwordAccountsError = this.getRequestFailureMessage(result, 'Daftar akun gagal dimuat');
                        }
                    } finally {
                        this.isLoadingManagedAccounts = false;
                    }
                },

                openAddRequestModal() {
                    if (!this.isLoggedIn) {
                        this.openAuthModal('login', true);
                        return;
                    }
                    this.showTitleError = false;
                    this.showArtistError = false;
                    this.titleError = '';
                    this.artistError = '';
                    this.showAddRequestModal = true;
                    this.$nextTick(() => {
                        const titleInput = this.$refs.addRequestTitleInput;
                        if (titleInput && !titleInput.disabled) {
                            titleInput.focus();
                            return;
                        }
                        this.$refs.addRequestDialog?.focus();
                    });
                },

                closeAddRequestModal() {
                    if (!this.showAddRequestModal || this.isLoading) return;
                    this.showAddRequestModal = false;
                    this.showTitleError = false;
                    this.showArtistError = false;
                    this.titleError = '';
                    this.artistError = '';
                    this.focusAddRequestTrigger();
                },

                focusAddRequestTrigger() {
                    this.$nextTick(() => {
                        const trigger = this.account ? this.$refs.addOwnRequestTrigger : this.$refs.addRequestTrigger;
                        trigger?.focus();
                    });
                },

                trapModalFocus(event, dialog) {
                    if (!dialog) return;

                    const focusableElements = Array.from(dialog.querySelectorAll(
                        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
                    )).filter((element) => element.getClientRects().length > 0);

                    if (focusableElements.length === 0) {
                        event.preventDefault();
                        dialog.focus();
                        return;
                    }

                    const firstElement = focusableElements[0];
                    const lastElement = focusableElements[focusableElements.length - 1];

                    if (event.shiftKey && document.activeElement === firstElement) {
                        event.preventDefault();
                        lastElement.focus();
                    } else if (!event.shiftKey && document.activeElement === lastElement) {
                        event.preventDefault();
                        firstElement.focus();
                    }
                },

                // Validasi input di frontend
                validateInput() {
                    // Reset error states
                    this.showTitleError = false;
                    this.showArtistError = false;
                    this.titleError = '';
                    this.artistError = '';
                    
                    // Trim input
                    const title = this.newRequest.title.trim();
                    const artist = this.newRequest.artist.trim();
                    
                    let isValid = true;
                    
                    // Validasi 1: Input tidak boleh kosong
                    if (!title) {
                        this.showTitleError = true;
                        this.titleError = 'Judul wajib diisi';
                        isValid = false;
                    }
                    
                    if (!artist) {
                        this.showArtistError = true;
                        this.artistError = 'Artis wajib diisi';
                        isValid = false;
                    }
                    
                    // Validasi 2: Panjang minimum
                    if (title && title.length < 2) {
                        this.showTitleError = true;
                        this.titleError = 'Minimal 2 karakter';
                        isValid = false;
                    }
                    
                    if (artist && artist.length < 2) {
                        this.showArtistError = true;
                        this.artistError = 'Minimal 2 karakter';
                        isValid = false;
                    }
                    
                    // Validasi 3: Panjang maksimum
                    if (title && title.length > 100) {
                        this.showTitleError = true;
                        this.titleError = 'Maksimal 100 karakter';
                        isValid = false;
                    }
                    
                    if (artist && artist.length > 100) {
                        this.showArtistError = true;
                        this.artistError = 'Maksimal 100 karakter';
                        isValid = false;
                    }
                    
                    // Validasi 4: Format karakter
                    const validCharsRegex = /^[^<>{}\u0000-\u001f]+$/u;
                    
                    if (title && !validCharsRegex.test(title)) {
                        this.showTitleError = true;
                        this.titleError = 'Karakter tidak valid';
                        isValid = false;
                    }
                    
                    if (artist && !validCharsRegex.test(artist)) {
                        this.showArtistError = true;
                        this.artistError = 'Karakter tidak valid';
                        isValid = false;
                    }
                    
                    // Validasi 5: Cek input yang sama berulang
                    if (title && artist && title.toLowerCase() === artist.toLowerCase()) {
                        this.showTitleError = true;
                        this.showArtistError = true;
                        this.titleError = 'Judul dan artis tidak boleh sama';
                        this.artistError = 'Judul dan artis tidak boleh sama';
                        isValid = false;
                    }
                    
                    // Validasi 6: Cek apakah judul hanya berisi angka
                    if (title && /^\d+$/.test(title)) {
                        this.showTitleError = true;
                        this.titleError = 'Judul tidak boleh hanya angka';
                        isValid = false;
                    }

                    return isValid;
                },
                
                // Format query tetap natural agar hasil pencarian lebih relevan
                prepareQuery(title, artist) {
                    return `${title.trim()} - ${artist.trim()}`;
                },
                
                // Add new request
                async addRequest() {
                    if (!this.isLoggedIn || this.addRequestBlocked) return;

                    // Validasi input
                    if (!this.validateInput()) {
                        return;
                    }
                    
                    // Cek batas antrian lokal
                    if (this.adminQueueFull) {
                        this.showToast(`Antrean penuh. Maksimal ${this.queueLimit} lagu`, 'warning');
                        return;
                    }
                    
                    this.isLoading = true;
                    
                    try {
                        const isPriorityRequest = this.priorityRequest;
                        const endpoint = isPriorityRequest && this.isAdmin ? '/admin/request-first' : '/request-song';
                        const result = await this.apiRequest(endpoint, {
                            method: 'POST',
                            headers: this.getAdminHeaders(true),
                            body: JSON.stringify({
                                query: this.prepareQuery(this.newRequest.title, this.newRequest.artist),
                                title: this.newRequest.title.trim(),
                                artist: this.newRequest.artist.trim(),
                                isPriority: isPriorityRequest
                            })
                        });

                        if (result.ok) {
                            // Reset form
                            this.newRequest = {
                                title: '',
                                artist: ''
                            };
                            this.priorityRequest = false;
                            this.showAddRequestModal = false;
                            this.focusAddRequestTrigger();
                            
                            await this.loadData();
                            
                            if (result.data?.request?.status === 'waiting') {
                                this.showToast(result.data.message, 'success');
                            } else if (result.data?.normalization?.changed) {
                                const normalizedSong = result.data?.request;
                                this.showToast(
                                    `Gemini memperbaiki: ${normalizedSong?.title} - ${normalizedSong?.artist} (#${result.data?.queuePosition})`,
                                    'success'
                                );
                            } else if (isPriorityRequest) {
                                this.showToast(`Prioritas ditambahkan (#${result.data?.queuePosition})`, 'success');
                            } else {
                                this.showToast(`Lagu ditambahkan (#${result.data?.queuePosition})`, 'success');
                            }
                        } else {
                            this.handleApiFailure(result, 'Gagal menambah lagu');
                        }
                    } catch (error) {
                        this.showToast('Gagal menambah lagu', 'error');
                    } finally {
                        this.isLoading = false;
                    }
                },
                
                async removeRequest(item) {
                    if (!this.canRemoveRequest(item)) return;
                    if (!confirm(item.status === 'waiting' ? 'Hapus lagu ini dari Request Saya?' : 'Hapus lagu ini dari antrean?')) return;
                    
                    try {
                        const result = await this.apiRequest(`/remove-request/${item.id}`, {
                            method: 'DELETE',
                            headers: this.getAdminHeaders()
                        });

                        if (result.ok) {
                            await this.loadData();
                            if (this.account) this.focusAddRequestTrigger();
                            this.showToast(`Lagu dihapus: ${result.data?.removed}`, 'success');
                        } else {
                            this.handleApiFailure(result, 'Gagal menghapus lagu');
                        }
                    } catch (error) {
                        this.showToast('Gagal menghapus lagu', 'error');
                    }
                },
                
                // Skip current request (Hanya Super Admin)
                async skipCurrent() {
                    if (!this.isAdmin || this.adminRole !== 'super') {
                        this.showToast('Khusus Super Admin', 'error');
                        return;
                    }
                    
                    if (!confirm('Lewati lagu ini?')) return;
                    
                    try {
                        const result = await this.apiRequest('/skip-current', {
                            method: 'POST',
                            headers: this.getAdminHeaders()
                        });

                        if (result.ok) {
                            await this.loadData();
                            this.showToast('Lagu dilewati', 'success');
                        } else {
                            this.handleApiFailure(result, 'Gagal melewati lagu');
                        }
                    } catch (error) {
                        this.showToast('Gagal melewati lagu', 'error');
                    }
                },
                
                // Force next request (Hanya Super Admin)
                async forceNext() {
                    if (!this.isAdmin || this.adminRole !== 'super') {
                        this.showToast('Khusus Super Admin', 'error');
                        return;
                    }
                    
                    if (!confirm('Putar lagu berikutnya?')) return;
                    
                    try {
                        const result = await this.apiRequest('/force-next', {
                            method: 'POST',
                            headers: this.getAdminHeaders()
                        });
                        
                        if (result.ok) {
                            await this.loadData();
                            this.showToast('Lagu berikutnya diputar', 'success');
                        } else {
                            this.handleApiFailure(result, 'Gagal memutar lagu berikutnya');
                        }
                    } catch (error) {
                        this.showToast('Gagal memutar lagu berikutnya', 'error');
                    }
                },
                
                // Clear all requests (Hanya Super Admin)
                async clearQueue() {
                    if (!this.isAdmin || this.adminRole !== 'super') {
                        this.showToast('Khusus Super Admin', 'error');
                        return;
                    }
                    
                    if (this.queue.length === 0) {
                        this.showToast('Antrean sudah kosong', 'info');
                        return;
                    }
                    
                    if (!confirm('Hapus semua lagu di antrean global dan yang menunggu di Request Saya?')) return;
                    
                    try {
                        const result = await this.apiRequest('/clear-requests', {
                            method: 'DELETE',
                            headers: this.getAdminHeaders()
                        });

                        if (result.ok) {
                            await this.loadData();
                            this.showToast(`${result.data?.clearedCount} lagu dihapus`, 'success');
                        } else {
                            this.handleApiFailure(result, 'Gagal mengosongkan antrean');
                        }
                    } catch (error) {
                        this.showToast('Gagal mengosongkan antrean', 'error');
                    }
                },

                // Move request up (Super Admin)
                async moveRequestUp(requestId, currentIndex) {
                    if (!this.isAdmin) {
                        this.showToast('Khusus admin', 'error');
                        return;
                    }

                    if (this.randomQueueEnabled) {
                        this.showToast('Matikan mode acak untuk mengubah posisi', 'warning');
                        return;
                    }
                    
                    const newPosition = currentIndex; // Pindah ke posisi sebelumnya
                    if (newPosition < 1) return;
                    
                    try {
                        const result = await this.apiRequest('/admin/move-request', {
                            method: 'POST',
                            headers: this.getAdminHeaders(true),
                            body: JSON.stringify({ 
                                requestId, 
                                newPosition 
                            })
                        });

                        if (result.ok) {
                            await this.loadData();
                            this.showToast('Posisi diperbarui', 'success');
                        } else {
                            this.handleApiFailure(result, 'Gagal mengubah posisi');
                        }
                    } catch (error) {
                        this.showToast('Gagal mengubah posisi', 'error');
                    }
                },
                
                // Move request down (Super Admin)
                async moveRequestDown(requestId, currentIndex) {
                    if (!this.isAdmin) {
                        this.showToast('Khusus admin', 'error');
                        return;
                    }

                    if (this.randomQueueEnabled) {
                        this.showToast('Matikan mode acak untuk mengubah posisi', 'warning');
                        return;
                    }
                    
                    const newPosition = currentIndex + 2; // Pindah ke posisi berikutnya
                    if (newPosition > this.queue.length) return;
                    
                    try {
                        const result = await this.apiRequest('/admin/move-request', {
                            method: 'POST',
                            headers: this.getAdminHeaders(true),
                            body: JSON.stringify({ 
                                requestId, 
                                newPosition 
                            })
                        });

                        if (result.ok) {
                            await this.loadData();
                            this.showToast('Posisi diperbarui', 'success');
                        } else {
                            this.handleApiFailure(result, 'Gagal mengubah posisi');
                        }
                    } catch (error) {
                        this.showToast('Gagal mengubah posisi', 'error');
                    }
                },

                async promoteRequestToPriority(item) {
                    if (!this.canPromoteRequest(item) || this.priorityUnavailable) return;

                    try {
                        const result = await this.apiRequest(`/request-priority/${item.id}`, {
                            method: 'POST',
                            headers: this.getAdminHeaders()
                        });

                        if (result.ok) {
                            await this.loadData();
                            if (this.account) this.focusAddRequestTrigger();
                            this.showToast('Prioritas aktif', 'success');
                        } else {
                            this.handleApiFailure(result, 'Gagal mengaktifkan prioritas');
                        }
                    } catch (error) {
                        this.showToast('Gagal mengaktifkan prioritas', 'error');
                    }
                },

                async toggleRandomQueue() {
                    if (!this.isAdmin || this.adminRole !== 'super') {
                        this.showToast('Khusus Super Admin', 'error');
                        return;
                    }

                    const nextValue = !this.randomQueueEnabled;

                    try {
                        const result = await this.apiRequest('/admin/queue-random-mode', {
                            method: 'POST',
                            headers: this.getAdminHeaders(true),
                            body: JSON.stringify({
                                enabled: nextValue
                            })
                        });

                        if (result.ok) {
                            this.randomQueueEnabled = Boolean(result.data?.randomQueueEnabled);
                            this.randomQueue = result.data?.randomQueue || this.randomQueue;
                            await this.loadData();
                            this.showToast(this.randomQueueEnabled ? 'Mode acak aktif' : 'Mode acak mati', 'success');
                        } else {
                            this.handleApiFailure(result, 'Gagal mengubah mode acak');
                        }
                    } catch (error) {
                        this.showToast('Gagal mengubah mode acak', 'error');
                    }
                },

                openRequestScheduleModal() {
                    if (!this.isAdmin || this.adminRole !== 'super' || !this.requestSchedule) return;
                    const { enabled, startTime, endTime } = this.requestSchedule;
                    this.requestScheduleForm = { enabled, startTime, endTime };
                    this.requestScheduleError = '';
                    this.showRequestScheduleModal = true;
                    this.$nextTick(() => this.$refs.requestScheduleEnabled?.focus());
                },

                closeRequestScheduleModal() {
                    if (!this.showRequestScheduleModal || this.isSavingRequestSchedule) return;
                    this.showRequestScheduleModal = false;
                    this.$nextTick(() => this.$refs.requestScheduleTrigger?.focus());
                },

                async saveRequestSchedule() {
                    if (!this.isAdmin || this.adminRole !== 'super' || this.isSavingRequestSchedule) return;
                    this.isSavingRequestSchedule = true;
                    this.requestScheduleError = '';
                    try {
                        const result = await this.apiRequest('/admin/request-schedule', {
                            method: 'POST',
                            headers: this.getAdminHeaders(true),
                            body: JSON.stringify(this.requestScheduleForm)
                        });
                        if (!result.ok) {
                            this.requestScheduleError = this.getRequestFailureMessage(result, 'Gagal menyimpan jadwal request');
                            if (this.shouldClearSessionOnError(result.data)) this.clearAdminSession(true);
                            return;
                        }
                        this.requestSchedule = result.data.requestSchedule;
                        this.showToast('Jadwal request disimpan', 'success');
                    } finally {
                        this.isSavingRequestSchedule = false;
                    }
                    this.closeRequestScheduleModal();
                },

                async resetSystemStats() {
                    if (!this.isAdmin || this.adminRole !== 'super') {
                        this.showToast('Khusus Super Admin', 'error');
                        return;
                    }

                    if (!confirm('Reset statistik pemutaran?')) return;

                    try {
                        const result = await this.apiRequest('/admin/reset-system-stats', {
                            method: 'POST',
                            headers: this.getAdminHeaders()
                        });

                        if (result.ok) {
                            await this.loadData();
                            this.showToast('Statistik direset', 'success');
                        } else {
                            this.handleApiFailure(result, 'Gagal mereset statistik');
                        }
                    } catch (error) {
                        this.showToast('Gagal mereset statistik', 'error');
                    }
                },

                async updateManagedPassword() {
                    if (!this.isAdmin || this.adminRole !== 'super' || this.isSavingManagedPassword) return;

                    const role = this.passwordManagementRole;
                    const username = this.passwordManagementUsername;
                    const password = this.passwordManagementValue;
                    const minLength = role === 'member' ? 8 : 4;
                    this.passwordManagementError = '';
                    if (role === 'member' && !username) {
                        this.passwordManagementError = 'Pilih akun divisi';
                        return;
                    }
                    if (!password.trim()) {
                        this.passwordManagementError = 'Isi password baru';
                        return;
                    }
                    if (password.length < minLength) {
                        this.passwordManagementError = `Password minimal ${minLength} karakter`;
                        return;
                    }
                    if (password.length > 100) {
                        this.passwordManagementError = 'Password maksimal 100 karakter';
                        return;
                    }
                    if (password !== this.passwordManagementConfirm) {
                        this.passwordManagementError = 'Konfirmasi password berbeda';
                        return;
                    }

                    this.isSavingManagedPassword = true;
                    try {
                        const result = await this.apiRequest('/admin/set-password', {
                            method: 'POST',
                            headers: this.getAdminHeaders(true),
                            body: JSON.stringify({ role, username, password })
                        });

                        if (result.ok) {
                            if (role === 'super') {
                                this.clearAdminSession();
                                this.$nextTick(() => this.$refs.authTrigger?.focus());
                                this.showToast('Password Super Admin diperbarui. Silakan masuk kembali.', 'info');
                            } else {
                                this.finishPasswordManagement();
                                this.showToast(`Password akun ${username} diperbarui`, 'success');
                            }
                        } else if (this.shouldClearSessionOnError(result.data)) {
                            this.clearAdminSession(true);
                        } else {
                            this.passwordManagementError = this.getRequestFailureMessage(result, 'Gagal memperbarui password');
                        }
                    } finally {
                        this.isSavingManagedPassword = false;
                    }
                },
                
                // Refresh all data
                async refreshAll() {
                    this.isRefreshing = true;
                    await this.loadData();
                    setTimeout(() => {
                        this.isRefreshing = false;
                    }, 500);
                    this.showToast('Data diperbarui', 'success');
                },
                
                // Update lock progress
                updateLockProgress() {
                    if (this.lockRemaining > 0 && this.lockInfo.originalLock > 0) {
                        const elapsed = (this.lockInfo.originalLock / 1000) - this.lockRemaining;
                        this.lockProgress = Math.min(100, (elapsed / (this.lockInfo.originalLock / 1000)) * 100);
                        
                        if (this.lockRemaining > 0) {
                            this.lockRemaining--;
                        }
                    } else {
                        this.lockProgress = 0;
                    }
                },
                
                applySession(data) {
                    this.adminToken = data.token || this.adminToken;
                    this.adminSessionExpires = data.expiresAt;
                    this.adminRole = data.role;
                    this.isAdmin = data.role === 'super';
                    this.account = data.account || null;
                    localStorage.setItem('adminToken', this.adminToken);
                    localStorage.setItem('adminExpires', this.adminSessionExpires);
                    localStorage.setItem('adminRole', this.adminRole);
                },

                async submitAuth() {
                    if (this.isSubmittingAuth) return;
                    this.isSubmittingAuth = true;
                    this.showAuthPassword = false;
                    this.authError = '';
                    const { name, division, username, password } = this.authForm;
                    const requests = {
                        register: ['/auth/register', { name, division, username, password }],
                        login: ['/auth/login', { username, password }],
                        super: ['/admin/login', { password }]
                    };

                    try {
                        const [endpoint, payload] = requests[this.authMode];
                        const result = await this.apiRequest(endpoint, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify(payload)
                        });

                        if (!result.ok) {
                            this.authError = this.getRequestFailureMessage(result, 'Gagal masuk');
                            return;
                        }

                        this.applySession(result.data);
                        const resume = this.resumeAddAfterLogin;
                        this.showAuthModal = false;
                        this.resumeAddAfterLogin = false;
                        this.authForm = { name: '', division: '', username: '', password: '' };
                        this.showToast(this.authMode === 'register' ? 'Akun berhasil dibuat' : 'Berhasil masuk', 'success');
                        if (resume) {
                            this.openAddRequestModal();
                        } else {
                            this.$nextTick(() => this.$refs.logoutTrigger?.focus());
                        }
                        await this.loadData();
                    } finally {
                        this.isSubmittingAuth = false;
                    }
                },

                async logout() {
                    await this.apiRequest('/auth/session', {
                        method: 'DELETE',
                        headers: this.getAdminHeaders()
                    });
                    this.clearAdminSession();
                    this.$nextTick(() => this.$refs.authTrigger?.focus());
                    await this.loadData();
                },

                async checkSession() {
                    const token = this.adminToken;
                    if (!token) return;
                    const result = await this.apiRequest('/auth/session', { headers: this.getAdminHeaders() });
                    if (token !== this.adminToken) return;
                    if (result.ok) {
                        this.applySession(result.data);
                    } else if (this.shouldClearSessionOnError(result.data)) {
                        this.clearAdminSession(true);
                    }
                },

                async loadServerFeatures() {
                    try {
                        const result = await this.apiRequest('/version');
                        if (result.ok) {
                            const data = result.data || {};
                            this.geminiNormalizationEnabled = Boolean(data.geminiNormalization?.enabled);
                        }
                    } catch (error) {
                        console.error('Feature status check error:', error);
                    }
                },
                
                // Format helpers
                formatDuration(ms) {
                    if (!ms) return '0:00';
                    const seconds = Math.round(ms / 1000);
                    const minutes = Math.floor(seconds / 60);
                    const remainingSeconds = seconds % 60;
                    return `${minutes}:${remainingSeconds.toString().padStart(2, '0')}`;
                },
                
                formatTime(timestamp, mobile = false) {
                    if (!timestamp) return '';
                    const date = new Date(timestamp);
                    const now = new Date();
                    const diff = now - date;
                    
                    if (diff < 60000) return 'Baru saja';
                    
                    if (date.toDateString() === now.toDateString()) {
                        return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                    }
                    
                    const yesterday = new Date(now);
                    yesterday.setDate(yesterday.getDate() - 1);
                    if (date.toDateString() === yesterday.toDateString()) {
                        if (mobile) {
                            return 'Kemarin';
                        }
                        return 'Kemarin ' + date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                    }
                    
                    if (mobile) {
                        return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
                    }
                    
                    return date.toLocaleDateString() + ' ' + date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                },
                
                formatWaitTime(seconds) {
                    if (!seconds || seconds <= 0) return 'Segera';
                    if (seconds < 60) return `${seconds} detik`;
                    
                    const minutes = Math.floor(seconds / 60);
                    if (minutes < 60) return `${minutes} menit`;
                    
                    const hours = Math.floor(minutes / 60);
                    const remainingMinutes = minutes % 60;
                    return `${hours} jam ${remainingMinutes} menit`;
                },
                
                calculateWaitTime(position, item = null) {
                    if (item && Number.isFinite(Number(item.estimatedWait))) {
                        return Math.max(0, Math.round(Number(item.estimatedWait)));
                    }
                    if (position <= 0) return 0;
                    
                    const currentRemaining = this.lockRemaining > 0 ? 
                        this.lockRemaining / 60 : 0;
                    
                    const avgSongDuration = (this.currentSong.duration || 180000) / 60000;
                    
                    return Math.round(currentRemaining + ((position - 1) * avgSongDuration));
                },
                
                // Toast notification
                showToast(message, type = 'info') {
                    if (this.toastTimeoutId) {
                        clearTimeout(this.toastTimeoutId);
                    }
                    this.toast = {
                        show: true,
                        message,
                        type
                    };
                    
                    // Untuk error, tambahkan durasi lebih lama
                    const duration = type === 'error' ? 5000 : 3000;
                    
                    this.toastTimeoutId = setTimeout(() => {
                        this.toast.show = false;
                        this.toastTimeoutId = null;
                    }, duration);
                }
            }
        }
        
        document.addEventListener('DOMContentLoaded', async function() {
            try {
                const response = await fetch('/health');
                if (!response.ok) {
                    console.warn('Server health check failed');
                }
            } catch (_) {
                console.warn('Server is not reachable');
            }
        });
