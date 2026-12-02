<div align="center">

<img src="../public/logo.svg" alt="" width="96" height="96">

# CodeHQ

**Kodlama ajanlarınızın karargâhı.**<br>
Kendi bilgisayarınızdaki Claude Code, Codex, Cursor ve OpenCode oturumlarını her cihazdan başlatın, izleyin, yönetin.

[![Lisans: AGPL-3.0-or-later](https://img.shields.io/badge/lisans-AGPL--3.0--or--later-453f3a)](../LICENSE)
[![Node.js 22+](https://img.shields.io/badge/node-22%2B-453f3a?logo=nodedotjs&logoColor=white)](../.nvmrc)
[![CloudCLI UI tabanlı](https://img.shields.io/badge/temel-CloudCLI%20UI-d97757)](https://github.com/siteboon/claudecodeui)

[English](../README.md) · **Türkçe**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../public/screenshots/desktop-dark.webp">
  <img src="../public/screenshots/desktop-light.webp" alt="Masaüstünde CodeHQ: solda projeler ve oturumlar, sağda bir Claude konuşması" width="880">
</picture>

</div>

Ajanlarınız kodunuzun olduğu yerde çalışır. CodeHQ bunun üstüne bir tarayıcı arayüzü koyar: terminalde başlattığınız
oturuma devam edin, onay isteğini telefondan yanıtlayın, değişiklikleri inceleyip commit'leyin. Arada bir CodeHQ bulutu
yoktur: sunucu sizindir, ajanlar kendi sağlayıcılarıyla mevcut ayarlarınız ve abonelikleriniz üzerinden konuşur.

> [!NOTE]
> CodeHQ, **CloudCLI UI (https://github.com/siteboon/claudecodeui)** projesinin değiştirilmiş bir sürümüdür ve
> [mustafakbaser](https://github.com/mustafakbaser) tarafından bağımsız olarak geliştirilir. Özgün proje değildir,
> Siteboon tarafından desteklenmez. Değişiklikler [NOTICE](../NOTICE) dosyasındadır.

## Öne çıkanlar

### CodeHQ'nun ekledikleri

| | |
|---|---|
| **Okunmamış oturumlar** | Siz yokken hangi oturumların ilerlediğini görün. İşaretler sayfa yenilenince kaybolmaz, bir cihazda okununca hepsinde kalkar. |
| **Bağlam göstergesi** | Claude'un bağlam penceresinin ne kadar dolduğunu görün, dolmadan tek dokunuşla sıkıştırın. |
| **Terminal bildirimleri** | Terminalde ya da editörde süren uzun bir Claude turu bitince veya sizi bekleyince haber alın. İsteğe bağlıdır. |
| **Görsel düzenleme** | Ekran görüntüsünü ajana göndermeden kırpın, işaretleyin, gizli bilgileri karartın. Karartılan pikseller ve üst veriler gizlenmez, silinir. |
| **Hızlı yeniden bağlanma** | Telefon ya da bilgisayar uyanır uyanmaz sohbet geri gelir. |
| **Eksiksiz Türkçe arayüz** | Eksiksiz kalmasını bir test denetler. |

<div align="center">
<img src="../public/screenshots/redact.webp" alt="İki gizli bilginin karartıldığı, bir hatanın kırmızıyla çerçevelendiği görsel düzenleyici" width="760">
</div>

### CloudCLI UI'dan gelenler

- Claude Code, Codex, Cursor ve OpenCode ile **sohbet**: canlı akış, onay istekleri, model ve efor seçimi, sıraya alınan
  ve zamanlanan mesajlar
- **Oturumlar** kendiliğinden bulunur. Sürdürün, çatallayın, sabitleyin, arayın, arşivleyin
- **Terminal, dosyalar ve editör** sohbetin yanında
- **Kaynak kontrolü**: stage, commit, karşılaştırma, dallar ve worktree'ler
- **MCP sunucuları, skill'ler ve eklentiler** arayüzden yönetilir
- Ajanlar için **tarayıcı** ve **[TaskMaster](https://github.com/eyaltoledano/claude-task-master)** panoları, ikisi de isteğe bağlı
- Betiklerden ajan çalıştırmak için **HTTP API** ve olaylar için webhook'lar

<div align="center">
<img src="../public/screenshots/mobile-sessions.webp" alt="Telefonda okunmamış sayılarıyla oturum listesi" width="270">
&nbsp;&nbsp;
<img src="../public/screenshots/mobile-chat.webp" alt="Telefonda bir konuşma" width="270">
</div>

## Kurulum

[Node.js](https://nodejs.org) 22 veya üstü, Git ve kurulup giriş yapılmış en az bir ajan CLI'ı gerekir. Örneğin
[Claude Code](https://docs.anthropic.com/en/docs/claude-code).

```bash
git clone https://github.com/mustafakbaser/codehq.git
cd codehq
npm install
npm run build
npm run server
```

<http://localhost:3001> adresini açıp hesabınızı oluşturun. Mevcut oturumlarınız listede olacak.

CodeHQ npm'de yayımlanmıyor. Kayıt defterinden `codehq` adlı bir paket kurmayın.

## Telefondan kullanım

Aynı ağdaysanız `http://<bilgisayarınız>:3001` adresini açın.

Dışarıdayken sunucuyu kapalı tutup VPN üzerinden erişin. [Tailscale](https://tailscale.com), anlık bildirimlerin ve
uygulama olarak kurmanın gerektirdiği HTTPS'i de sağlar:

```bash
tailscale serve --bg 3001
```

Yazdırdığı adresi açıp sayfayı ana ekrana ekleyin.

## Ayarlar

[`.env.example`](../.env.example) dosyasını `.env` olarak kopyalayıp gerekeni değiştirin. Dosya olmadan da varsayılanlar çalışır.

| Değişken | Varsayılan | Görevi |
|---|---|---|
| `SERVER_PORT` | `3001` | Arayüzün ve API'nin portu |
| `HOST` | `0.0.0.0` | Dinlenecek adres. `127.0.0.1` yalnızca bu bilgisayara açar |
| `DATABASE_PATH` | `~/.cloudcli/auth.db` | Hesap, tercihler ve oturum dizini |
| `CLOUDCLI_ALLOWED_ORIGINS` | yok | Sayfaları sunucuyu çağırabilecek diğer web adresleri, virgülle ayrılır. Örnek: `https://code.example.com` |
| `CLOUDCLI_ALLOWED_HOSTS` | yok | İlk hesabın oluşturulabileceği alan adları, virgülle ayrılır |
| `CLAUDE_CLI_PATH` | `claude` | Claude Code komutu |
| `CONTEXT_WINDOW` | `160000` | Claude gerçek değeri bildirene kadar varsayılan pencere |

Veri klasörü ve `CLOUDCLI_*` değişkenleri özgün adlarını korur, böylece mevcut CloudCLI UI veritabanı olduğu gibi çalışır.

## Güvenlik

Ajanlar **sizin** işletim sistemi yetkilerinizle çalışır. CodeHQ'ya giriş yapabilen biri sizin adınıza dosya okuyup
komut çalıştırabilir. Erişimi bir terminale erişim gibi düşünün.

- **Portu internete açmayın.** VPN ya da TLS'li bir ters vekil sunucu kullanın.
- Sunucu varsayılan olarak **tüm ağ arayüzlerini** dinler. Yalnızca bu bilgisayar kullanacaksa `HOST=127.0.0.1` yapın.
- Tek hesap vardır ve onu ilk giren oluşturur. İlk açılışta hemen, en az 12 karakterlik güçlü bir parolayla hesabınızı
  oluşturun. Hesap `localhost` ya da bir IP adresi üzerinden, veya `CLOUDCLI_ALLOWED_HOSTS` ya da
  `CLOUDCLI_ALLOWED_ORIGINS` içinde yazan bir adla oluşturulabilir.
- Başka sitelerin sayfaları sunucuyu çağıramaz. Ters vekil sunucu `Host` başlığını portuyla birlikte iletmelidir
  (nginx'te `proxy_set_header Host $http_host;`). İletmiyorsa adresini `CLOUDCLI_ALLOWED_ORIGINS` içine yazın.
- Başarısız girişler adres başına yavaşlatılır. Aynı bilgisayardaki vekil sunucu `X-Forwarded-For` göndermezse bütün
  ziyaretçileri tek adres sayılır.
- İsteğe bağlı `API_KEY` yalnızca `/api` isteklerini kapsar. WebSocket bağlantıları (sohbet, terminal) giriş
  belirtecine dayanır.
- Çıkış yapmak o girişi sunucuda sonlandırır ve açık bağlantılarını kapatır.
- Bir proje, kendiliğinden komut çalıştıran Claude ayarları taşıyabilir: hook'lar, MCP sunucuları, kimlik bilgisi
  yardımcıları. Bunlar ancak projeye güvendiğinizi onaylarsanız yüklenir. O zamana kadar Claude orada yalnızca sizin
  ayarlarınızla, yani projenin `CLAUDE.md` dosyası, becerileri ve `.mcp.json` dosyası olmadan çalışır. Kararı proje
  satırındaki kalkandan değiştirebilirsiniz. Cursor, Codex ve OpenCode proje dosyalarında kendi kurallarını uygular.
- Onay sormayan izin modlarını yalnızca kaybetmeyi göze aldığınız ortamlarda kullanın.

Güvenlik açığı bulursanız herkese açık yazmayın, [GitHub profili](https://github.com/mustafakbaser) üzerinden ulaşın.

## Güncelleme

```bash
git pull
npm install
npm run build
```

Ardından sunucuyu yeniden başlatın. Geri alma betiği olan migration'lar [CHANGELOG.md](../CHANGELOG.md) dosyasında yazar.

## Geliştirme

```bash
npm run dev           # arayüz :5173, sunucu :3001
npm run typecheck
npm run lint
npm run test:client   # arayüz
npm test              # sunucu
```

Kod kuralları [AGENTS.md](../AGENTS.md), katkı akışı [CONTRIBUTING.md](../CONTRIBUTING.md) dosyasındadır.

## Lisans ve köken

[AGPL-3.0-or-later](../LICENSE), dosyanın sonundaki ek koşullarla birlikte. Değiştirdiğiniz CodeHQ'yu ağ üzerinden
başkalarına kullandırırsanız kaynak kodunu da sunmanız gerekir.

CodeHQ, CloudCLI UI (https://github.com/siteboon/claudecodeui) temel alınarak geliştirilmiştir, Copyright Siteboon AI
B.V. and contributors. "CloudCLI" ve "Siteboon" adları sahiplerine aittir ve yalnızca kökeni belirtmek için kullanılır.
Özgün projenin barındırılan hizmeti, masaüstü uygulaması ve Docker imajları CodeHQ'nun parçası değildir.
