// インターネットにつながない環境での使い方。設定ヘルプとは別のページ（#help?page=offline）。
export const helpOfflineContent = `
<header class="help-intro"><p><a href="#help">← 設定ヘルプへ戻る</a></p><h2>オフラインで使うときの手順</h2><p>Chinachu thorn は、インターネットにつながなくても使えます。番組表も録画も放送波から取るので、家の中のネットワークだけで動きます。</p><p>ここでは、切り離す前の準備と、時計のずれへの備え方を説明します。</p></header>
<section class="help-section panel"><h3>つながっているうちにやること</h3>
<p>インストールと更新にはインターネットが必要です。次の準備も、切り離す前に済ませておきましょう。</p>
<ul><li><strong>シリーズ辞書</strong>：使いたい辞書を ON にして、取得が終わるまで待ちます。Wikipedia は過去の分を少しずつ集めるので、日数がかかります。待てないときは「Wikipediaの取得開始年」を新しい年にしてください。</li><li><strong>chrony</strong>：時計を合わせるためのソフトです。下の手順2で入れます。</li></ul>
</section>
<section class="help-section panel"><h3>切り離した後の設定</h3>
<ul><li><strong>シリーズ辞書</strong>：取得済みなら ON のままにします。OFF にすると、取得済みの情報も使われなくなります。新しい番組の情報は増えません。取得していない辞書は、OFF で構いません。</li><li><strong>ファイル名</strong>：シリーズ辞書がないなら、「録画設定」の「シリーズに紐付いた番組情報を使用」は OFF にしておきます。</li><li><strong>時刻差の確認</strong>：「時計」の「定期的に時刻差を確認」を ON にすると、放送とのずれが3秒を超えたときに画面で知らせます。時計は変わりません。</li><li><strong>通知</strong>：家の中のメールサーバーか、コマンドを使います。</li><li><strong>Chinachu の更新</strong>：新しい版のお知らせは届きません。更新するときだけ、インターネットにつないでください。</li></ul>
</section>
<section class="help-section panel"><h3>時計のずれについて</h3>
<p>オフラインでは、インターネットの時刻合わせ（NTP）が使えないため、サーバーの時計が少しずつずれていくことがあります。</p>
<p>ある程度のずれは、Chinachu の側で吸収します。番組が始まる少し前から準備し、番組の切り替わりは放送波の番組情報で見分けているためです。ただし、次の範囲を超えると影響が出てきます。</p>
<ul><li><strong>5秒を超える遅れ</strong>：録画の準備が間に合わず、番組の頭が欠けることがあります。</li><li><strong>30秒を超えるずれ</strong>：2段階認証（2FA）のコードが通らず、ログインできないことがあります。</li><li><strong>5分を超える進み</strong>：番組が終わったと見なして、録画を途中で止めることがあります。</li></ul>
<p><strong>時計合わせの利用を検討してください。</strong>Chinachu には、放送波の時刻（TOT）を読み取り、chrony を使ってサーバーの時計を合わせる機能があります。遅れが気になる場合は、下の手順で定期的に合わせておくと安心です。</p>
<p><strong>時計をわざと進めておく必要はありません。</strong>余裕を増やしたいときは、設定の「録画設定」にある<a href="#help?section=help-topic-19">「チューナー引継ぎ時間」</a>（はじめは10秒）を長くしてください。20秒にすれば、15秒ほどの遅れまで吸収できます。</p>
<p>チューナーが足りないときは、次の番組のために、前の番組の終わりを早めに切ることがあります。引継ぎ時間が長いほど、また時計が進んでいるほど、早く切れます。前の番組を最後まで録りたいなら、「チューナー不足時の優先」を「終了優先」（はじめの設定）にするか、ルールの「録画の優先保護」を使ってください。その代わり、次の番組の頭が欠けることがあります。</p>
</section>
<section class="help-section panel"><h3>放送波で時計を合わせる手順</h3>
<p>放送波には時刻が入っています。その時刻を Mirakurun から読み取り、chrony を通してサーバーの時計を合わせます。インターネットで時刻を合わせられる環境では、この手順は要りません。</p>
<ol><li><p><strong>タイムゾーンを確かめる。</strong><code>Time zone: Asia/Tokyo</code> と出れば OK です。</p><pre><code>timedatectl</code></pre><p>違うときは、日本時間に変えます。日本時間でないと、時計が大きくずれてしまいます。</p><pre><code>sudo timedatectl set-timezone Asia/Tokyo</code></pre></li>
<li><p><strong>chrony を入れる。</strong>インターネットにつながっているうちに入れてください（Ubuntu・Linux Mint・Debian の場合）。</p><pre><code>sudo apt install chrony</code></pre></li>
<li><p><strong>手動で時刻を合わせられるようにする。</strong>設定に <code>manual</code> の1行を足して、chrony を再起動します。足すのは1回だけです。</p><pre><code>echo manual | sudo tee -a /etc/chrony/chrony.conf</code></pre><pre><code>sudo systemctl restart chrony</code></pre></li>
<li><p><strong>時計のずれを確かめる。</strong>設定の「時計」にある「手動で時刻を確認・補正する」を開き、「確認のみ」のコマンドを実行します。お使いの環境に合わせたコマンドが出るので、そのままコピーできます。</p><p><code>diffSeconds</code> が、サーバーと放送の時刻の差（秒）です。このコマンドでは、時計は変わりません。</p></li>
<li><p><strong>時計を合わせる。</strong>同じ場所の「時刻補正」のコマンドを実行します。<code>--gr-channel 13</code> の数字は、お住まいの地域で受信できる地デジの物理チャンネルに変えてください。<code>--gr-channel 13</code> を消すと、自動で選びます。</p><p>差が1秒以上のときだけ合わせます。1秒未満なら <code>adjust.shouldAdjust : false</code> と出て、何もせずに終わります。そのままで大丈夫です。</p><p>合わせたときは、<code>settime.executed</code> と <code>makestep.executed</code> が <code>true</code> になり、<code>post.diffSeconds</code> が小さくなっていれば成功です。</p></li>
<li><p><strong>定期的に合わせる。</strong>うまくいったら、同じ場所の「管理者向け：補正を定期実行する例」にある1行を、次のコマンドで開いた画面に足します。例のままなら、6時間ごとに合わせます。</p><pre><code>sudo crontab -e</code></pre><p>結果は、次のコマンドで見られます。</p><pre><code>tail -n 30 /var/log/chinachu-broadcast-clock.log</code></pre></li></ol>
<p><strong>設定の「定期的に時刻差を確認」は、調べて知らせるだけです。</strong>時計を合わせるには、上の手順が必要です。</p>
</section>
<section class="help-section panel"><h3>時計合わせで困ったとき</h3>
<ul><li><strong><code>guard.reason</code> と出て終わる</strong>：録画中、次の録画まで約10分以内、地デジのチューナーに空きがない、のどれかで見送っています。時間をおいて試してください。定期実行なら、次の回にまた試します。</li><li><strong><code>505 Facility not enabled in daemon</code> と出る</strong>：手順3の <code>manual</code> がまだ効いていません。足してあるかを確かめて、chrony を再起動してください。</li><li><strong>2段階認証のコードが通らない</strong>：サーバーの時計がずれていないかを確かめ、上の手順で合わせてください。</li><li><strong>Chinachu の更新後に定期実行が動かない</strong>：Node.js の場所が変わることがあります。設定の「時計」に出ている1行と見比べて、違っていれば直してください。</li></ul>
</section>
`;
