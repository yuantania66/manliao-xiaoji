// The approved illustrated guest identities, in asset order.
const GUEST_IDENTITIES = [
  ["戴绿围巾的小熊", "scarf"],
  ["抱花的小白兔", "flowers"],
  ["茶杯前的小猫", "cup"],
  ["戴紫围巾的小狐狸", "scarf"],
  ["戴绒帽的小企鹅", "hat"],
  ["叶子旁的小鹿", "plant"],
  ["戴蓝帽的小熊", "hat"],
  ["抱着萝卜的小白兔", "carrot"],
  ["戴圆眼镜的小猫", "glasses"],
  ["抱书的小狐狸", "book"],
  ["戴红围巾的小企鹅", "scarf"],
  ["戴花环的小鹿", "flowers"],
  ["抱着蜜罐的小熊", "honey"],
  ["戴蝴蝶结的小白兔", "bow"],
  ["抱鱼的小猫", "fish"],
  ["捧着信的小狐狸", "envelope"],
  ["戴耳罩的小企鹅", "earmuffs"],
  ["挂着铃铛的小鹿", "bell"],
  ["背着包的小熊", "backpack"],
  ["抱着草莓的小白兔", "strawberry"],
  ["抱着毛线球的小猫", "yarn"],
  ["撑伞的小狐狸", "umbrella"],
  ["捧杯的小企鹅", "cup"],
  ["捧着树苗的小鹿", "plant"],
  ["拿着相机的小熊", "camera"],
  ["抱着月亮的小白兔", "moon"],
  ["拿着画笔的小猫", "brush"],
  ["捧着星星的小狐狸", "star"],
  ["捧鱼的小企鹅", "fish"],
  ["系着围裙的小鹿", "apron"],
  ["在看书的小熊", "book"],
  ["爱拍照的小白兔", "camera"],
  ["戴着红围巾的小猫", "scarf"],
  ["爱吃草莓的小狐狸", "strawberry"],
  ["抱着月亮的小企鹅", "moon"],
  ["戴着圆眼镜的小鹿", "glasses"],
  ["抱着小鱼的小熊", "fish"],
  ["挂着铃铛的小白兔", "bell"],
  ["戴着花环的小猫", "flowers"],
  ["捧着树苗的小狐狸", "plant"],
  ["戴着蝴蝶结的小企鹅", "bow"],
  ["爱写信的小鹿", "envelope"],
  ["抱着毛线球的小熊", "yarn"],
  ["抱书的小白兔", "book"],
  ["拿着相机的小猫", "camera"],
  ["抱着萝卜的小狐狸", "carrot"],
  ["捧着星星的小企鹅", "star"],
  ["捧杯的小鹿", "cup"],
  ["抱着月亮的小熊", "moon"],
  ["背着包的小白兔", "backpack"],
  ["抱着草莓的小猫", "strawberry"],
  ["挂着铃铛的小狐狸", "bell"],
  ["抱着蜜罐的小企鹅", "honey"],
  ["撑伞的小鹿", "umbrella"],
  ["捧着树苗的小熊", "plant"],
  ["戴红围巾的小白兔", "scarf"],
  ["捧着信的小猫", "envelope"],
  ["拿着相机的小狐狸", "camera"],
  ["拿着画笔的小企鹅", "brush"],
  ["捧着星星的小鹿", "star"]
];

const FIRST_BATCH_SIZE = 30;
const GUEST_IDENTITY_POOL_KEY = "xinqingGuestIdentityPool:v1";
const isIdentityId = (id) => Number.isInteger(id) && id >= 0 && id < GUEST_IDENTITIES.length;
const getGuestAvatarPath = (id) => isIdentityId(id) ? `/assets/generated-identity/avatar-${id}.svg` : "";

const readGuestPool = () => {
  try {
    const saved = wx.getStorageSync(GUEST_IDENTITY_POOL_KEY);
    if ((saved?.available === FIRST_BATCH_SIZE || saved?.available === GUEST_IDENTITIES.length) &&
        Array.isArray(saved.seen) && saved.seen.length <= saved.available &&
        saved.seen.every((id) => isIdentityId(id) && id < saved.available)) {
      return { available: saved.available, seen: new Set(saved.seen) };
    }
  } catch {
    // Optional draw history must not prevent choosing a guest identity.
  }
  return { available: FIRST_BATCH_SIZE, seen: new Set() };
};

const refillGuestPool = (pool) => {
  if ((pool.available - pool.seen.size) * 10 < pool.available * 3) {
    pool.available = GUEST_IDENTITIES.length;
  }
};

const drawGuestIdentity = (currentId) => {
  const pool = readGuestPool();
  if (isIdentityId(currentId)) {
    if (currentId >= FIRST_BATCH_SIZE) pool.available = GUEST_IDENTITIES.length;
    pool.seen.add(currentId);
  }
  refillGuestPool(pool);
  const eligible = Array.from({ length: pool.available }, (_, id) => id).filter((id) => id !== currentId);
  let available = eligible.filter((id) => !pool.seen.has(id));
  if (!available.length) available = eligible;
  if (isIdentityId(currentId)) {
    // The archive cycles through the same six animals. Prefer a different animal and prop.
    const feature = GUEST_IDENTITIES[currentId][1];
    const repetition = (id) => Number(id % 6 === currentId % 6) + Number(GUEST_IDENTITIES[id][1] === feature);
    const minimum = Math.min(...available.map(repetition));
    available = available.filter((id) => repetition(id) === minimum);
  }
  const id = available[Math.floor(Math.random() * available.length)];
  pool.seen.add(id);
  refillGuestPool(pool);
  try {
    wx.setStorageSync(GUEST_IDENTITY_POOL_KEY, { available: pool.available, seen: [...pool.seen] });
  } catch {
    // The current choice remains usable when history cannot be saved.
  }
  return { id, nickname: `游客·${GUEST_IDENTITIES[id][0]}`, avatarPath: getGuestAvatarPath(id) };
};

module.exports = { drawGuestIdentity, getGuestAvatarPath };
