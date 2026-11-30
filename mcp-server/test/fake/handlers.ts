// Handlers for the operations the fake Jellyfin serves, keyed "METHOD /Template" like the paths
// in test/fixtures/openapi-subset.json. Each one copies what the Jellyfin 12.4 controller and the
// manager behind it do, including the errors they throw and the order they check things in.

import path from 'node:path';
import type { AuthInfo, FakeServer } from './jellyfin.ts';
import {
  BACKUP_DIR,
  BACKUP_OPTIONS_DEFAULTS,
  CATALOG,
  type CatalogPackage,
  type CatalogVersion,
  FAKE_ASSEMBLY_VERSION,
  FAKE_VERSION,
  INSTALLED_PLUGIN_DEFAULTS,
  LIBRARY_OPTIONS_DEFAULTS,
  MIN_DATE,
  NAMED_DEFAULTS,
  NAMED_SCHEMAS,
  REPOSITORY_DEFAULTS,
  SERVER_CONFIG_DEFAULTS,
  SERVER_ID,
  STABLE_REPO_URL,
  USER_CONFIGURATION_DEFAULTS,
  USER_POLICY_CLASS_DEFAULTS,
  USER_VIEWS,
} from './defaults.ts';
import {
  type Obj,
  ZERO_ID,
  clone,
  compareVersions,
  defaultsFor,
  getCI,
  isPlainObject,
  materialize,
  newFindings,
  normalizePath,
  stripNulls,
  validate,
} from './schema.ts';
import {
  type FakeDevice,
  type FakeItem,
  type FakeLibrary,
  type FakePlugin,
  type FakeTask,
  type FakeUser,
  Raw,
  argNull,
  byName,
  compactStamp,
  forbid,
  jsonError,
  md5,
  newHex,
  notFound,
  nowIso,
  requireText,
  thrown,
  validationError,
} from './state.ts';

export interface Call {
  fake: FakeServer;
  method: string;
  path: string;
  /** "METHOD /Template" of the matched operation. */
  endpoint: string;
  /** Path parameters; uuid ones in the "N" form. */
  params: Record<string, string>;
  /** Query parameters bound by bindQuery, with the spec's defaults filled in. */
  query: Obj;
  /** The query string as sent. */
  search: URLSearchParams;
  /** The JSON body, parsed and validated against the spec; undefined when none was sent. */
  body: unknown;
  rawBody: Buffer;
  auth: AuthInfo;
}

type Handler = (call: Call) => unknown;

const IP = '127.0.0.1';
const USER_MANAGER = 'Jellyfin.Server.Implementations.Users.UserManager';
const SESSION_MANAGER = 'Emby.Server.Implementations.Session.SessionManager';
const INSTALLATION_MANAGER = 'Emby.Server.Implementations.Updates.InstallationManager';
const PLUGIN_MANAGER = 'Emby.Server.Implementations.Plugins.PluginManager';
const BACKUP_SERVICE = 'Jellyfin.Server.Implementations.FullSystemBackup.BackupService';
const BAD_USER_NAME =
  "Usernames can contain unicode symbols, numbers (0-9), dashes (-), underscores (_), apostrophes ('), and periods (.)";
const VALID_USER_NAME = /^(?!\s)[\p{L}\p{N}\p{M}\p{Pc} \-'.@+]+(?<!\s)$/u;
const RUN_TIME_TICKS = 20_000_000;

function ref(name: string): Obj {
  return { $ref: `#/components/schemas/${name}` };
}

/** What a C# constructor gives: schema defaults overlaid with the values the class sets. */
function classDefaults(schema: string, overrides: Obj): Obj {
  return { ...(defaultsFor(ref(schema)) as Obj), ...clone(overrides) };
}

const USER_POLICY_BASE = classDefaults('UserPolicy', USER_POLICY_CLASS_DEFAULTS);
const USER_CONFIGURATION_BASE = classDefaults('UserConfiguration', USER_CONFIGURATION_DEFAULTS);
const LIBRARY_OPTIONS_BASE = classDefaults('LibraryOptions', LIBRARY_OPTIONS_DEFAULTS);

export function newUserConfiguration(): Obj {
  return clone(USER_CONFIGURATION_BASE);
}

export function newLibraryOptions(): Obj {
  return clone(LIBRARY_OPTIONS_BASE);
}

function nullReference(): never {
  throw thrown('NullReferenceException', 'Object reference not set to an instance of an object.');
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function isAdmin(user: FakeUser): boolean {
  return user.Policy.IsAdministrator === true;
}

function isDisabled(user: FakeUser): boolean {
  return user.Policy.IsDisabled === true;
}

// ---------------------------------------------------------------------------------------------
// DTOs

export function userDto(user: FakeUser): Obj {
  const hasPassword = user.Password !== '';
  return {
    Name: user.Name,
    ServerId: SERVER_ID,
    Id: user.Id,
    HasPassword: hasPassword,
    HasConfiguredPassword: hasPassword,
    HasConfiguredEasyPassword: false,
    EnableAutoLogin: false,
    LastLoginDate: user.LastLoginDate,
    LastActivityDate: user.LastActivityDate,
    Configuration: clone(user.Configuration),
    Policy: clone(user.Policy),
  };
}

function sessionDto(device: FakeDevice, user: FakeUser | undefined): Obj {
  return {
    PlayState: { CanSeek: false, IsPaused: false, IsMuted: false, RepeatMode: 'RepeatNone', PlaybackOrder: 'Default' },
    AdditionalUsers: [],
    Capabilities: { PlayableMediaTypes: [], SupportedCommands: [], SupportsMediaControl: false, SupportsPersistentIdentifier: true },
    RemoteEndPoint: IP,
    PlayableMediaTypes: [],
    Id: md5(`session:${device.DeviceId}:${device.AppName}:${device.UserId}`),
    UserId: device.UserId,
    UserName: user?.Name,
    Client: device.AppName,
    LastActivityDate: device.DateLastActivity,
    LastPlaybackCheckIn: MIN_DATE,
    DeviceName: device.DeviceName,
    DeviceId: device.DeviceId,
    ApplicationVersion: device.AppVersion,
    IsActive: true,
    SupportsMediaControl: false,
    SupportsRemoteControl: false,
    NowPlayingQueue: [],
    NowPlayingQueueFullItems: [],
    HasCustomDeviceName: false,
    ServerId: SERVER_ID,
    SupportedCommands: [],
  };
}

function publicInfo(fake: FakeServer): Obj {
  const name = asString(fake.db.config.ServerName);
  return {
    LocalAddress: fake.url,
    ServerName: name !== undefined && name !== '' ? name : 'fake-jellyfin',
    Version: FAKE_VERSION,
    ProductName: 'Jellyfin Server',
    OperatingSystem: '',
    Id: SERVER_ID,
    StartupWizardCompleted: fake.db.config.IsStartupWizardCompleted === true,
  };
}

// ---------------------------------------------------------------------------------------------
// Users and sessions

function checkUserName(name: unknown): string {
  const text = typeof name === 'string' ? name : '';
  if (text.trim() === '' || !VALID_USER_NAME.test(text)) throw thrown('ArgumentException', `${BAD_USER_NAME} (Parameter 'name')`);
  return text;
}

function renameUser(fake: FakeServer, user: FakeUser, newName: unknown): void {
  const name = checkUserName(newName);
  if (fake.db.users.some((other) => other.Id !== user.Id && other.Name.toLowerCase() === name.toLowerCase())) {
    throw thrown('ArgumentException', `A user with the name '${name}' already exists.`);
  }
  user.Name = name;
}

function changePassword(fake: FakeServer, user: FakeUser, newPassword: string): void {
  if (isAdmin(user) && newPassword.trim() === '') {
    throw thrown('ArgumentException', "Admin user passwords must not be empty (Parameter 'newPassword')");
  }
  user.Password = newPassword;
  fake.addActivity({ Name: `Password was changed for user ${user.Name}`, Type: 'UserPasswordChanged', UserId: user.Id });
}

function incrementInvalidLogins(fake: FakeServer, user: FakeUser): void {
  const count = (Number(user.Policy.InvalidLoginAttemptCount) || 0) + 1;
  user.Policy.InvalidLoginAttemptCount = count;
  const configured = Number(user.Policy.LoginAttemptsBeforeLockout);
  let limit: number | undefined;
  if (configured === 0) limit = isAdmin(user) ? 5 : 3;
  else if (Number.isInteger(configured) && configured > 0) limit = configured;
  if (limit !== undefined && count >= limit) {
    user.Policy.IsDisabled = true;
    fake.addActivity({ Name: `User ${user.Name} has been locked out`, Type: 'UserLockedOut', UserId: user.Id, Severity: 'Error' });
    fake.log('WRN', USER_MANAGER, `Disabling user ${user.Name} due to ${count} unsuccessful login attempts.`);
  }
}

/** UserManager.AuthenticateUser: the user on success, null on a wrong password. */
function authenticateUser(fake: FakeServer, username: unknown, password: string, isUserSession: boolean): FakeUser | null {
  if (typeof username !== 'string' || username.trim() === '') {
    fake.log('INF', USER_MANAGER, `Authentication request without username has been denied (IP: ${IP}).`);
    throw argNull('username');
  }
  const user = fake.userByName(username);
  if (!user) {
    fake.log('INF', USER_MANAGER, `Authentication request for ${username} has been denied (IP: ${IP}).`);
    throw thrown('AuthenticationException', 'Invalid username or password entered.');
  }
  if (isDisabled(user)) {
    fake.log(
      'INF',
      USER_MANAGER,
      `Authentication request for ${username} has been denied because this account is currently disabled (IP: ${IP}).`,
    );
    throw thrown('SecurityException', `The ${user.Name} account is currently disabled. Please consult with your administrator.`);
  }
  const success = user.Password === '' ? password === '' : password === user.Password;
  if (success) {
    if (isUserSession) {
      const now = nowIso();
      user.LastActivityDate = now;
      user.LastLoginDate = now;
    }
    user.Policy.InvalidLoginAttemptCount = 0;
    fake.log('INF', USER_MANAGER, `Authentication request for ${user.Name} has succeeded.`);
    return user;
  }
  incrementInvalidLogins(fake, user);
  fake.log('INF', USER_MANAGER, `Authentication request for ${user.Name} has been denied (IP: ${IP}).`);
  return null;
}

/** ArgumentException.ThrowIfNullOrEmpty with the expression Jellyfin passes. */
function requireHeaderValue(value: string | undefined, expression: string): string {
  if (value === undefined) throw argNull(expression);
  if (value === '') throw thrown('ArgumentException', `The value cannot be an empty string. (Parameter '${expression}')`);
  return value;
}

function login(call: Call): Obj {
  const { fake, auth } = call;
  const app = requireHeaderValue(auth.client, 'request.App');
  const deviceId = requireHeaderValue(auth.deviceId, 'request.DeviceId');
  const deviceName = requireHeaderValue(auth.deviceName, 'request.DeviceName');
  const appVersion = requireHeaderValue(auth.version, 'request.AppVersion');
  const username = getCI(call.body, 'Username');
  const password = asString(getCI(call.body, 'Pw')) ?? '';
  const user = authenticateUser(fake, username, password, true);
  if (!user) {
    fake.addActivity({
      Name: `Failed login try from ${String(username)}`,
      Type: 'AuthenticationFailed',
      Severity: 'Error',
      ShortOverview: `IP address: ${IP}`,
    });
    throw thrown('AuthenticationException', 'Invalid username or password entered.');
  }
  for (const old of fake.db.devices.filter((device) => device.UserId === user.Id && device.DeviceId === deviceId)) {
    fake.endSession(old);
  }
  fake.log('INF', SESSION_MANAGER, `Creating new access token for user ${user.Id}`);
  const now = nowIso();
  const session: FakeDevice = {
    AccessToken: newHex(16),
    UserId: user.Id,
    DeviceId: deviceId,
    DeviceName: deviceName,
    AppName: app,
    AppVersion: appVersion,
    DateCreated: now,
    DateLastActivity: now,
  };
  fake.db.devices.push(session);
  fake.issuedTokens.add(session.AccessToken);
  fake.addActivity({
    Name: `${user.Name} is online from ${deviceName}`,
    Type: 'SessionStarted',
    UserId: user.Id,
    ShortOverview: `IP address: ${IP}`,
  });
  fake.addActivity({
    Name: `${user.Name} successfully authenticated`,
    Type: 'AuthenticationSucceeded',
    UserId: user.Id,
    ShortOverview: `IP address: ${IP}`,
  });
  return { User: userDto(user), SessionInfo: sessionDto(session, user), AccessToken: session.AccessToken, ServerId: SERVER_ID };
}

/** The user a "userId" query parameter names, falling back to the caller (RequestHelpers.GetUserId). */
function requestUser(call: Call): { id: string | undefined; user: FakeUser | undefined } {
  const given = asString(call.query.userId);
  const caller = call.auth.user;
  if (given !== undefined && given !== ZERO_ID && caller && given !== caller.Id && !call.auth.isAdmin) {
    throw thrown('SecurityException', 'Forbidden');
  }
  const id = given !== undefined && given !== ZERO_ID ? given : caller?.Id;
  return { id, user: id === undefined ? undefined : call.fake.userById(id) };
}

// ---------------------------------------------------------------------------------------------
// Libraries

/** ManagedFileSystem.GetValidFilename, then Trim(). */
function validFilename(name: string): string {
  // eslint-disable-next-line no-control-regex
  return name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').trim();
}

function virtualFolder(fake: FakeServer, library: FakeLibrary): Obj {
  const info: Obj = {
    Name: library.Name,
    Locations: [...library.Locations].sort(),
    CollectionType: library.CollectionType,
  };
  if (fake.isLive(library)) {
    info.ItemId = library.ItemId;
    info.LibraryOptions = clone(library.LibraryOptions);
    const scan = fake.scans.get(library);
    info.RefreshStatus = scan ? 'Active' : 'Idle';
    if (scan) info.RefreshProgress = fake.progress(scan.start);
  }
  return info;
}

function samePaths(a: string[], b: string[]): boolean {
  const left = a.map(normalizePath).sort();
  const right = b.map(normalizePath).sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function addMediaPath(fake: FakeServer, name: string, mediaPath: unknown): void {
  if (typeof mediaPath !== 'string' || mediaPath.trim() === '') throw thrown('ArgumentException', 'path');
  if (!fake.isDir(mediaPath)) throw thrown('FileNotFoundException', 'The path does not exist.');
  const library = fake.libraryByName(name);
  if (!library) {
    const shortcut = `${path.posix.parse(mediaPath).name}.mblink`;
    throw thrown('DirectoryNotFoundException', `Could not find a part of the path '${USER_VIEWS}/${name}/${shortcut}'.`);
  }
  library.Locations.push(mediaPath);
  const infos: Obj[] = Array.isArray(library.LibraryOptions.PathInfos) ? library.LibraryOptions.PathInfos : [];
  infos.push({ Path: mediaPath });
  // LibraryManager.SyncLibraryOptionsToLocations
  if (library.Locations.length !== infos.length) {
    for (const location of library.Locations) {
      if (!infos.some((info) => info?.Path === location)) infos.push({ Path: location });
    }
  }
  library.LibraryOptions.PathInfos = infos;
}

interface TypeProviders {
  metadata: string[];
  images: string[];
  imageTypes: string[];
  imageOptions: Array<[string, number, number]>;
}

const VIDEO_IMAGE_OPTIONS: Array<[string, number, number]> = [
  ['Backdrop', 1, 1280],
  ['Art', 0, 0],
  ['Disc', 0, 0],
  ['Primary', 1, 0],
  ['Banner', 0, 0],
  ['Thumb', 1, 0],
  ['Logo', 1, 0],
];

/** Metadata providers of a Jellyfin 12.4 server with only the bundled plugins. */
const PROVIDERS: Record<string, TypeProviders> = {
  Movie: {
    metadata: ['TheMovieDb', 'The Open Movie Database'],
    images: ['TheMovieDb', 'The Open Movie Database', 'Embedded Image Extractor', 'Screen Grabber'],
    imageTypes: ['Primary', 'Art', 'BoxRear', 'Banner', 'Logo', 'Thumb', 'Disc', 'Backdrop'],
    imageOptions: VIDEO_IMAGE_OPTIONS,
  },
  Series: {
    metadata: ['TheMovieDb', 'The Open Movie Database'],
    images: ['TheMovieDb'],
    imageTypes: ['Primary', 'Art', 'Banner', 'Logo', 'Thumb', 'Backdrop'],
    imageOptions: [
      ['Backdrop', 1, 1280],
      ['Art', 0, 0],
      ['Primary', 1, 0],
      ['Banner', 1, 0],
      ['Thumb', 1, 0],
      ['Logo', 1, 0],
    ],
  },
  Season: {
    metadata: ['TheMovieDb'],
    images: ['TheMovieDb'],
    imageTypes: ['Primary', 'Banner', 'Thumb', 'Backdrop'],
    imageOptions: [
      ['Backdrop', 0, 1280],
      ['Primary', 1, 0],
      ['Banner', 0, 0],
      ['Thumb', 0, 0],
    ],
  },
  Episode: {
    metadata: ['TheMovieDb', 'The Open Movie Database'],
    images: ['TheMovieDb', 'The Open Movie Database', 'Embedded Image Extractor', 'Screen Grabber'],
    imageTypes: ['Primary'],
    imageOptions: [
      ['Backdrop', 0, 1280],
      ['Primary', 1, 0],
    ],
  },
  BoxSet: {
    metadata: ['TheMovieDb'],
    images: ['TheMovieDb'],
    imageTypes: ['Primary', 'Art', 'Banner', 'Disc', 'Logo', 'Thumb', 'Backdrop'],
    imageOptions: [
      ['Backdrop', 1, 1280],
      ['Primary', 1, 0],
      ['Thumb', 1, 0],
      ['Logo', 1, 0],
      ['Art', 0, 0],
      ['Disc', 0, 0],
      ['Banner', 0, 0],
    ],
  },
  Book: { metadata: [], images: [], imageTypes: ['Primary'], imageOptions: [] },
  Playlist: { metadata: [], images: [], imageTypes: ['Primary'], imageOptions: [] },
  MusicArtist: {
    metadata: ['MusicBrainz', 'TheAudioDB'],
    images: ['TheAudioDB'],
    imageTypes: ['Primary', 'Art', 'Banner', 'Logo', 'Thumb', 'Backdrop'],
    imageOptions: [
      ['Backdrop', 1, 1280],
      ['Banner', 0, 0],
      ['Art', 0, 0],
      ['Logo', 1, 0],
    ],
  },
  MusicAlbum: {
    metadata: ['MusicBrainz', 'TheAudioDB'],
    images: ['TheAudioDB'],
    imageTypes: ['Primary', 'Disc', 'Backdrop'],
    imageOptions: [
      ['Backdrop', 0, 1280],
      ['Disc', 0, 0],
    ],
  },
  Audio: { metadata: ['MusicBrainz'], images: ['Image Extractor'], imageTypes: ['Primary'], imageOptions: [] },
  MusicVideo: {
    metadata: ['The Open Movie Database'],
    images: ['The Open Movie Database', 'Embedded Image Extractor', 'Screen Grabber'],
    imageTypes: ['Primary', 'Art', 'Banner', 'Logo', 'Thumb', 'Disc', 'Backdrop'],
    imageOptions: VIDEO_IMAGE_OPTIONS,
  },
  Video: { metadata: [], images: ['Embedded Image Extractor', 'Screen Grabber'], imageTypes: ['Primary', 'Thumb'], imageOptions: [] },
  Photo: { metadata: [], images: [], imageTypes: ['Primary'], imageOptions: [] },
};

const TYPES_BY_CONTENT: Record<string, string[]> = {
  boxsets: ['BoxSet'],
  playlists: ['Playlist'],
  movies: ['Movie'],
  tvshows: ['Series', 'Season', 'Episode'],
  books: ['Book'],
  music: ['MusicArtist', 'MusicAlbum', 'Audio', 'MusicVideo'],
  homevideos: ['Video', 'Photo'],
  photos: ['Video', 'Photo'],
  musicvideos: ['MusicVideo'],
};
const DEFAULT_TYPES = ['Series', 'Season', 'Episode', 'Movie'];
const NFO_TYPES = new Set(['Movie', 'Series', 'Season', 'Episode', 'MusicVideo', 'MusicAlbum', 'MusicArtist', 'Video']);

function metadataOptionsFor(fake: FakeServer, types: string[]): Obj[] {
  const all: unknown[] = Array.isArray(fake.db.config.MetadataOptions) ? fake.db.config.MetadataOptions : [];
  const wanted = types.map((type) => type.toLowerCase());
  return all.filter((entry): entry is Obj => isPlainObject(entry) && wanted.includes(String(entry.ItemType ?? '').toLowerCase()));
}

function enabledByConfig(fake: FakeServer, types: string[], key: string, name: string): boolean {
  const options = metadataOptionsFor(fake, types);
  return (
    options.length === 0 ||
    options.some((entry) => !asStrings(entry[key]).some((disabled) => disabled.toLowerCase() === name.toLowerCase()))
  );
}

function metadataFetcherDefault(fake: FakeServer, name: string, type: string, isNew: boolean): boolean {
  if (isNew) {
    if (name === 'TheMovieDb') return !['Season', 'Episode', 'MusicVideo'].includes(type);
    return ['TheTVDB', 'TheAudioDB', 'MusicBrainz'].includes(name);
  }
  return enabledByConfig(fake, [type], 'DisabledMetadataFetchers', name);
}

function imageFetcherDefault(fake: FakeServer, name: string, type: string, isNew: boolean): boolean {
  if (isNew) {
    if (name === 'TheMovieDb') return !['Series', 'Season', 'Episode', 'MusicVideo'].includes(type);
    return ['TheTVDB', 'Screen Grabber', 'TheAudioDB', 'Image Extractor'].includes(name);
  }
  return enabledByConfig(fake, [type], 'DisabledImageFetchers', name);
}

function availableOptions(fake: FakeServer, contentType: unknown, isNew: boolean): Obj {
  const types = TYPES_BY_CONTENT[String(contentType ?? '')] ?? DEFAULT_TYPES;
  const hasNfo = types.some((type) => NFO_TYPES.has(type));
  return {
    MetadataSavers: hasNfo
      ? [{ Name: 'Nfo', DefaultEnabled: isNew ? false : enabledByConfig(fake, types, 'DisabledMetadataSavers', 'Nfo') }]
      : [],
    MetadataReaders: hasNfo ? [{ Name: 'Nfo', DefaultEnabled: true }] : [],
    SubtitleFetchers: [],
    LyricFetchers: [],
    MediaSegmentProviders: [],
    TypeOptions: types.map((type) => {
      const providers = PROVIDERS[type] ?? { metadata: [], images: [], imageTypes: [], imageOptions: [] };
      return {
        Type: type,
        MetadataFetchers: providers.metadata.map((name) => ({
          Name: name,
          DefaultEnabled: metadataFetcherDefault(fake, name, type, isNew),
        })),
        ImageFetchers: providers.images.map((name) => ({ Name: name, DefaultEnabled: imageFetcherDefault(fake, name, type, isNew) })),
        SimilarItemProviders: [],
        SupportedImageTypes: [...providers.imageTypes],
        DefaultImageOptions: providers.imageOptions.map(([imageType, limit, minWidth]) => ({
          Type: imageType,
          Limit: limit,
          MinWidth: minWidth,
        })),
      };
    }),
  };
}

// ---------------------------------------------------------------------------------------------
// Items

/** ItemFields that gate DTO properties; everything else is always sent. */
const GATED_FIELDS: Record<string, string[]> = {
  Path: ['Path'],
  Overview: ['Overview'],
  Genres: ['Genres', 'GenreItems'],
  Tags: ['Tags'],
  ProviderIds: ['ProviderIds'],
  People: ['People'],
  Studios: ['Studios'],
  Taglines: ['Taglines'],
  DateCreated: ['DateCreated'],
  SortName: ['SortName'],
  ExternalUrls: ['ExternalUrls'],
  MediaSources: ['MediaSources'],
  MediaStreams: ['MediaStreams'],
  ChildCount: ['ChildCount'],
  ParentId: ['ParentId'],
  OriginalTitle: ['OriginalTitle'],
  Etag: ['Etag'],
  CanDelete: ['CanDelete'],
  CanDownload: ['CanDownload'],
  Width: ['Width'],
  Height: ['Height'],
  Settings: ['LockedFields', 'LockData', 'ForcedSortName'],
  CustomRating: ['CustomRating'],
  DateLastSaved: ['DateLastSaved'],
  DateLastRefreshed: ['DateLastRefreshed'],
  DisplayPreferencesId: ['DisplayPreferencesId'],
  PlayAccess: ['PlayAccess'],
  IsHD: ['IsHD'],
  ProductionLocations: ['ProductionLocations'],
  RemoteTrailers: ['RemoteTrailers'],
};

interface DtoOptions {
  fields: Set<string> | 'all';
  user: FakeUser | undefined;
  images: boolean;
  userData: boolean;
}

function gate(dto: Obj, options: DtoOptions): Obj {
  if (options.fields !== 'all') {
    for (const [field, keys] of Object.entries(GATED_FIELDS)) {
      if (!options.fields.has(field)) for (const key of keys) delete dto[key];
    }
  }
  if (!options.images) {
    delete dto.ImageTags;
    delete dto.BackdropImageTags;
    delete dto.ImageBlurHashes;
  }
  if (!options.user || !options.userData) delete dto.UserData;
  return dto;
}

function nameId(kind: string, name: string): string {
  return md5(`${kind}:${name.toLowerCase()}`);
}

export function sortName(name: string): string {
  return name
    .toLowerCase()
    .replace(/^(the|a|an)\s+/, '')
    .replace(/[.+%]/g, ' ')
    .replace(/[,&\-{}']/g, '')
    .trim();
}

function mediaStreams(): Obj[] {
  return [
    {
      Codec: 'h264',
      TimeBase: '1/1000',
      VideoRange: 'SDR',
      VideoRangeType: 'SDR',
      DisplayTitle: '240p H264 SDR',
      IsInterlaced: false,
      BitRate: 331000,
      BitDepth: 8,
      RefFrames: 1,
      IsDefault: true,
      IsForced: false,
      IsHearingImpaired: false,
      Height: 240,
      Width: 320,
      AverageFrameRate: 10,
      RealFrameRate: 10,
      Profile: 'High',
      Type: 'Video',
      AspectRatio: '4:3',
      Index: 0,
      IsExternal: false,
      IsTextSubtitleStream: false,
      SupportsExternalStream: false,
      PixelFormat: 'yuv420p',
      Level: 13,
      IsAnamorphic: false,
    },
    {
      Codec: 'aac',
      TimeBase: '1/1000',
      DisplayTitle: 'AAC - Mono - Default',
      IsInterlaced: false,
      ChannelLayout: 'mono',
      BitRate: 69000,
      Channels: 1,
      SampleRate: 44100,
      IsDefault: true,
      IsForced: false,
      IsHearingImpaired: false,
      Profile: 'LC',
      Type: 'Audio',
      Index: 1,
      IsExternal: false,
      IsTextSubtitleStream: false,
      SupportsExternalStream: false,
    },
  ];
}

function externalUrls(providerIds: Obj): Obj[] {
  const urls: Obj[] = [];
  const tmdb = asString(getCI(providerIds, 'Tmdb'));
  const imdb = asString(getCI(providerIds, 'Imdb'));
  if (tmdb) urls.push({ Name: 'TheMovieDb', Url: `https://www.themoviedb.org/movie/${tmdb}` });
  if (imdb) urls.push({ Name: 'IMDb', Url: `https://www.imdb.com/title/${imdb}` });
  return urls;
}

function itemDto(item: FakeItem, options: DtoOptions): Obj {
  const genres = asStrings(item.Genres);
  const studios = asStrings(item.Studios);
  const providerIds: Obj = isPlainObject(item.ProviderIds) ? item.ProviderIds : {};
  const container = path.posix.extname(item.Path).slice(1).toLowerCase() || 'mkv';
  const dto: Obj = {
    Name: item.Name,
    OriginalTitle: item.OriginalTitle,
    ServerId: SERVER_ID,
    Id: item.Id,
    Etag: md5(JSON.stringify(item)),
    DateCreated: item.DateCreated,
    DateLastSaved: item.DateLastSaved,
    DateLastRefreshed: item.DateLastRefreshed,
    CanDelete: true,
    CanDownload: true,
    HasSubtitles: false,
    Container: container,
    SortName: sortName(asString(item.ForcedSortName) ?? item.Name),
    ForcedSortName: item.ForcedSortName,
    PremiereDate: item.PremiereDate,
    EndDate: item.EndDate,
    ExternalUrls: externalUrls(providerIds),
    MediaSources: [
      {
        Protocol: 'File',
        Id: item.Id,
        Path: item.Path,
        Type: 'Default',
        Container: container,
        Size: item.Size,
        Name: path.posix.parse(item.Path).name,
        IsRemote: false,
        RunTimeTicks: RUN_TIME_TICKS,
        SupportsTranscoding: true,
        SupportsDirectStream: true,
        SupportsDirectPlay: true,
        VideoType: 'VideoFile',
        MediaStreams: mediaStreams(),
        MediaAttachments: [],
        Formats: [],
        Bitrate: 400000,
        DefaultAudioStreamIndex: 1,
      },
    ],
    CriticRating: item.CriticRating,
    ProductionLocations: asStrings(item.ProductionLocations),
    Path: item.Path,
    OfficialRating: item.OfficialRating,
    CustomRating: item.CustomRating,
    PreferredMetadataLanguage: item.PreferredMetadataLanguage,
    PreferredMetadataCountryCode: item.PreferredMetadataCountryCode,
    Overview: item.Overview,
    Taglines: typeof item.Tagline === 'string' ? [item.Tagline] : [],
    Genres: genres,
    CommunityRating: item.CommunityRating,
    RunTimeTicks: RUN_TIME_TICKS,
    PlayAccess: 'Full',
    ProductionYear: item.ProductionYear,
    IndexNumber: item.IndexNumber,
    ParentIndexNumber: item.ParentIndexNumber,
    RemoteTrailers: [],
    ProviderIds: clone(providerIds),
    IsHD: false,
    IsFolder: false,
    ParentId: item.ParentId,
    Type: item.Type,
    People: Array.isArray(item.People) ? clone(item.People) : [],
    Studios: studios.map((name) => ({ Name: name, Id: nameId('studio', name) })),
    GenreItems: genres.map((name) => ({ Name: name, Id: nameId('genre', name) })),
    UserData: {
      PlaybackPositionTicks: 0,
      PlayCount: 0,
      IsFavorite: false,
      Played: false,
      Key: item.Id,
      ItemId: item.Id,
    },
    DisplayPreferencesId: md5(`displayprefs:${item.Id}`),
    Tags: asStrings(item.Tags),
    MediaStreams: mediaStreams(),
    VideoType: 'VideoFile',
    ImageTags: {},
    BackdropImageTags: [],
    ImageBlurHashes: {},
    LocationType: 'FileSystem',
    MediaType: 'Video',
    LockedFields: asStrings(item.LockedFields),
    LockData: item.LockData === true,
    Width: 320,
    Height: 240,
  };
  return gate(dto, options);
}

function folderDto(fake: FakeServer, library: FakeLibrary, options: DtoOptions): Obj {
  const id = library.ItemId ?? ZERO_ID;
  const dto: Obj = {
    Name: library.Name,
    ServerId: SERVER_ID,
    Id: id,
    Etag: md5(JSON.stringify(library)),
    DateCreated: library.DateCreated,
    CanDelete: false,
    CanDownload: false,
    SortName: sortName(library.Name),
    ExternalUrls: [],
    Path: `${USER_VIEWS}/${library.Name}`,
    Taglines: [],
    Genres: [],
    PlayAccess: 'Full',
    RemoteTrailers: [],
    ProviderIds: {},
    IsFolder: true,
    ParentId: md5('aggregate-folder'),
    Type: 'CollectionFolder',
    People: [],
    Studios: [],
    GenreItems: [],
    UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false, Key: id, ItemId: id },
    ChildCount: fake.db.items.filter((item) => item.ParentId === id).length,
    DisplayPreferencesId: md5(`displayprefs:${id}`),
    Tags: [],
    CollectionType: library.CollectionType === 'mixed' ? undefined : library.CollectionType,
    ImageTags: {},
    BackdropImageTags: [],
    ImageBlurHashes: {},
    LocationType: 'FileSystem',
    MediaType: 'Unknown',
    LockedFields: [],
    LockData: false,
  };
  return gate(dto, options);
}

type Entry = { kind: 'item'; item: FakeItem } | { kind: 'folder'; library: FakeLibrary };

function entryName(entry: Entry): string {
  return entry.kind === 'item' ? entry.item.Name : entry.library.Name;
}

function entrySortName(entry: Entry): string {
  return entry.kind === 'item' ? sortName(asString(entry.item.ForcedSortName) ?? entry.item.Name) : sortName(entry.library.Name);
}

function entryValue(entry: Entry, key: string): unknown {
  return entry.kind === 'item' ? entry.item[key] : key === 'DateCreated' ? entry.library.DateCreated : undefined;
}

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === undefined || a === null) return -1;
  if (b === undefined || b === null) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), 'en', { sensitivity: 'base' });
}

const SORT_KEYS = new Set(['SortName', 'Name', 'ProductionYear', 'DateCreated', 'PremiereDate', 'CommunityRating', 'CriticRating', 'Random']);

function compareEntries(sortBy: string, a: Entry, b: Entry): number {
  switch (sortBy) {
    case 'Name':
      return compareValues(entryName(a), entryName(b));
    case 'ProductionYear':
    case 'DateCreated':
    case 'PremiereDate':
    case 'CommunityRating':
    case 'CriticRating':
      return compareValues(entryValue(a, sortBy), entryValue(b, sortBy));
    case 'Random':
      return 0;
    case 'SortName':
      return compareValues(entrySortName(a), entrySortName(b));
    default:
      return compareValues(entrySortName(a), entrySortName(b));
  }
}

const NO_MATCH_FILTERS = new Set(['IsPlayed', 'IsFavorite', 'IsResumable', 'Likes', 'Dislikes', 'IsFavoriteOrLikes']);
/** /Items parameters the fake applies or can safely ignore. */
const ITEMS_PARAMETERS = new Set(
  [
    'userId',
    'ids',
    'parentId',
    'recursive',
    'searchTerm',
    'fields',
    'includeItemTypes',
    'excludeItemTypes',
    'filters',
    'sortBy',
    'sortOrder',
    'genres',
    'tags',
    'years',
    'enableUserData',
    'enableImages',
    'enableTotalRecordCount',
    'startIndex',
    'limit',
    'hasTmdbId',
    'hasImdbId',
    'hasOverview',
    'isMissing',
    'mediaTypes',
    'imageTypeLimit',
    'enableImageTypes',
    'collapseBoxSetItems',
    'isPlaceHolder',
  ].map((name) => name.toLowerCase()),
);

function noteUnsupportedParameters(call: Call, operationParameters: string[]): void {
  const known = new Set(operationParameters.map((name) => name.toLowerCase()));
  for (const key of new Set([...call.search.keys()].map((name) => name.toLowerCase()))) {
    if (known.has(key) && !ITEMS_PARAMETERS.has(key)) {
      call.fake.note(`GET /Items: the fake does not implement the ${key} parameter, so its results ignore it`);
    }
  }
}

function hasProvider(entry: Entry, name: string): boolean {
  if (entry.kind !== 'item') return false;
  const value = getCI(entry.item.ProviderIds, name);
  return typeof value === 'string' && value !== '';
}

function queryItems(call: Call): Obj {
  const { fake, query } = call;
  noteUnsupportedParameters(call, fake.operationParameters(call.endpoint));
  const { id: userId, user } = requestUser(call);
  if (userId !== undefined && !user) {
    throw thrown('ResourceNotFoundException', "Exception of type 'MediaBrowser.Common.Extensions.ResourceNotFoundException' was thrown.");
  }
  const live = fake.db.libraries.filter((library) => fake.isLive(library));
  const asItem = (item: FakeItem): Entry => ({ kind: 'item', item });
  const asFolder = (library: FakeLibrary): Entry => ({ kind: 'folder', library });
  const ids = asStrings(query.ids);
  const parentId = asString(query.parentId);
  let entries: Entry[];
  if (ids.length > 0) {
    entries = [
      ...live.filter((library) => ids.includes(library.ItemId ?? '')).map(asFolder),
      ...fake.db.items.filter((item) => ids.includes(item.Id)).map(asItem),
    ];
  } else if (parentId !== undefined) {
    entries = fake.db.items.filter((item) => item.ParentId === parentId).map(asItem);
  } else if (query.recursive === true) {
    entries = fake.db.items.map(asItem);
  } else {
    entries = live.map(asFolder);
  }

  const include = asStrings(query.includeItemTypes);
  const exclude = asStrings(query.excludeItemTypes);
  const filters = asStrings(query.filters);
  const searchTerm = asString(query.searchTerm)?.toLowerCase();
  const genres = asStrings(query.genres).map((genre) => genre.toLowerCase());
  const tags = asStrings(query.tags).map((tag) => tag.toLowerCase());
  const years: number[] = Array.isArray(query.years) ? query.years.filter((year: unknown) => typeof year === 'number') : [];
  const mediaTypes = asStrings(query.mediaTypes);
  entries = entries.filter((entry) => {
    const type = entry.kind === 'item' ? entry.item.Type : 'CollectionFolder';
    if (include.length > 0 && !include.includes(type)) return false;
    if (exclude.includes(type)) return false;
    if (filters.includes('IsFolder') && entry.kind !== 'folder') return false;
    if (filters.includes('IsNotFolder') && entry.kind !== 'item') return false;
    if (filters.some((filter) => NO_MATCH_FILTERS.has(filter))) return false;
    if (searchTerm !== undefined) {
      const names = [entryName(entry), entry.kind === 'item' ? asString(entry.item.OriginalTitle) ?? '' : ''];
      if (!names.some((name) => name.toLowerCase().includes(searchTerm))) return false;
    }
    if (genres.length > 0) {
      const own = entry.kind === 'item' ? asStrings(entry.item.Genres).map((genre) => genre.toLowerCase()) : [];
      if (!genres.some((genre) => own.includes(genre))) return false;
    }
    if (tags.length > 0) {
      const own = entry.kind === 'item' ? asStrings(entry.item.Tags).map((tag) => tag.toLowerCase()) : [];
      if (!tags.some((tag) => own.includes(tag))) return false;
    }
    if (years.length > 0 && !(entry.kind === 'item' && years.includes(Number(entry.item.ProductionYear)))) return false;
    if (typeof query.hasTmdbId === 'boolean' && hasProvider(entry, 'Tmdb') !== query.hasTmdbId) return false;
    if (typeof query.hasImdbId === 'boolean' && hasProvider(entry, 'Imdb') !== query.hasImdbId) return false;
    if (typeof query.hasOverview === 'boolean') {
      const overview = entry.kind === 'item' ? asString(entry.item.Overview) ?? '' : '';
      if ((overview !== '') !== query.hasOverview) return false;
    }
    if (query.isMissing === true) return false;
    if (mediaTypes.length > 0 && !mediaTypes.includes(entry.kind === 'item' ? 'Video' : 'Unknown')) return false;
    return true;
  });

  const sortBy = asStrings(query.sortBy);
  const sortOrder = asStrings(query.sortOrder);
  const keys = sortBy.length > 0 ? sortBy : ['SortName'];
  for (const key of keys) if (!SORT_KEYS.has(key)) fake.note(`GET /Items: the fake sorts by SortName instead of ${key}`);
  entries.sort((a, b) => {
    for (let index = 0; index < keys.length; index++) {
      const order = sortOrder[index] ?? sortOrder[0] ?? 'Ascending';
      const result = compareEntries(keys[index] ?? 'SortName', a, b);
      if (result !== 0) return order === 'Descending' ? -result : result;
    }
    return 0;
  });

  const start = typeof query.startIndex === 'number' ? Math.max(0, query.startIndex) : 0;
  const limit = typeof query.limit === 'number' ? Math.max(0, query.limit) : undefined;
  const page = entries.slice(start, limit === undefined ? undefined : start + limit);
  const options: DtoOptions = {
    fields: new Set(asStrings(query.fields)),
    user,
    images: query.enableImages !== false,
    userData: query.enableUserData !== false,
  };
  return {
    Items: page.map((entry) => (entry.kind === 'item' ? itemDto(entry.item, options) : folderDto(fake, entry.library, options))),
    TotalRecordCount: query.enableTotalRecordCount === false ? page.length : entries.length,
    StartIndex: start,
  };
}

function numberOrUndefined(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function dateOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : undefined;
}

function setOrDelete(item: FakeItem, key: string, value: unknown): void {
  if (value === undefined || value === null) delete item[key];
  else item[key] = value;
}

/** ItemUpdateController.UpdateItem. The body is a BaseItemDto, which the fixture does not check. */
function updateItem(item: FakeItem, body: Obj): void {
  item.Name = asString(getCI(body, 'Name')) ?? '';
  setOrDelete(item, 'ForcedSortName', asString(getCI(body, 'ForcedSortName')));
  const originalTitle = asString(getCI(body, 'OriginalTitle'));
  setOrDelete(item, 'OriginalTitle', originalTitle !== undefined && originalTitle.trim() !== '' ? originalTitle : undefined);
  setOrDelete(item, 'CriticRating', numberOrUndefined(getCI(body, 'CriticRating')));
  setOrDelete(item, 'CommunityRating', numberOrUndefined(getCI(body, 'CommunityRating')));
  setOrDelete(item, 'IndexNumber', numberOrUndefined(getCI(body, 'IndexNumber')));
  setOrDelete(item, 'ParentIndexNumber', numberOrUndefined(getCI(body, 'ParentIndexNumber')));
  setOrDelete(item, 'Overview', asString(getCI(body, 'Overview')));
  item.Genres = asStrings(getCI(body, 'Genres'));
  item.Tags = asStrings(getCI(body, 'Tags'));
  const taglines = getCI(body, 'Taglines');
  if (Array.isArray(taglines)) setOrDelete(item, 'Tagline', asString(taglines[0]));
  const studios = getCI(body, 'Studios');
  if (Array.isArray(studios)) item.Studios = studios.map((studio) => asString(getCI(studio, 'Name')) ?? '').filter((name) => name !== '');
  const dateCreated = dateOrUndefined(getCI(body, 'DateCreated'));
  if (dateCreated !== undefined) item.DateCreated = dateCreated;
  setOrDelete(item, 'EndDate', dateOrUndefined(getCI(body, 'EndDate')));
  setOrDelete(item, 'PremiereDate', dateOrUndefined(getCI(body, 'PremiereDate')));
  setOrDelete(item, 'ProductionYear', numberOrUndefined(getCI(body, 'ProductionYear')));
  const officialRating = asString(getCI(body, 'OfficialRating'));
  setOrDelete(item, 'OfficialRating', officialRating !== undefined && officialRating.trim() !== '' ? officialRating : undefined);
  setOrDelete(item, 'CustomRating', asString(getCI(body, 'CustomRating')));
  const locations = getCI(body, 'ProductionLocations');
  if (Array.isArray(locations)) item.ProductionLocations = asStrings(locations);
  setOrDelete(item, 'PreferredMetadataCountryCode', asString(getCI(body, 'PreferredMetadataCountryCode')));
  setOrDelete(item, 'PreferredMetadataLanguage', asString(getCI(body, 'PreferredMetadataLanguage')));
  item.LockData = getCI(body, 'LockData') === true;
  const lockedFields = getCI(body, 'LockedFields');
  if (Array.isArray(lockedFields)) item.LockedFields = asStrings(lockedFields);
  const people = getCI(body, 'People');
  if (Array.isArray(people)) item.People = clone(people);
  const providerIds = getCI(body, 'ProviderIds');
  // request.ProviderIds.ToList() throws when the client leaves ProviderIds out.
  if (!isPlainObject(providerIds)) throw argNull('source');
  const kept: Obj = {};
  for (const [key, value] of Object.entries(providerIds)) {
    if (typeof value === 'string' && value !== '') kept[key] = value;
  }
  item.ProviderIds = kept;
  item.DateLastSaved = nowIso();
}

const SAMPLE_RESULT: Obj = {
  Name: 'Jellyfin MCP E2E Sample',
  ProviderIds: { Tmdb: '999999', Imdb: 'tt9999999' },
  ProductionYear: 2024,
  PremiereDate: '2024-05-01T00:00:00.000Z',
  ImageUrl: 'https://image.tmdb.org/t/p/original/jellyfin-mcp-e2e-sample.jpg',
  SearchProviderName: 'TheMovieDb',
  Overview: 'A two-second test clip.',
  Artists: [],
};

// ---------------------------------------------------------------------------------------------
// Tasks, plugins and packages

function findTask(fake: FakeServer, taskId: string): FakeTask {
  const task = fake.db.tasks.find((candidate) => candidate.Id.toLowerCase() === taskId.toLowerCase());
  if (!task) throw notFound();
  return task;
}

function checkTrigger(trigger: unknown): Obj {
  if (!isPlainObject(trigger)) nullReference();
  // TaskTriggerInfo.Type defaults to DailyTrigger when the client leaves it out.
  trigger.Type ??= 'DailyTrigger';
  const missing = (name: string): never => {
    throw thrown('ArgumentException', `Info did not contain a ${name}. (Parameter 'info')`);
  };
  switch (trigger.Type) {
    case 'DailyTrigger':
      if (trigger.TimeOfDayTicks === undefined) missing('TimeOfDayTicks');
      break;
    case 'WeeklyTrigger':
      if (trigger.TimeOfDayTicks === undefined) missing('TimeOfDayTicks');
      if (trigger.DayOfWeek === undefined) missing('DayOfWeek');
      break;
    case 'IntervalTrigger':
      if (trigger.IntervalTicks === undefined) missing('IntervalTicks');
      break;
    default:
      break;
  }
  return trigger;
}

function pluginInfo(plugin: FakePlugin): Obj {
  return {
    Name: plugin.Name,
    Version: plugin.Version,
    ConfigurationFileName: plugin.ConfigurationFileName,
    Description: plugin.Description,
    Id: plugin.Id,
    CanUninstall: plugin.CanUninstall,
    HasImage: plugin.HasImage,
    Status: plugin.Status,
  };
}

/** PluginManager.GetPlugin(id): the newest version with that id. */
function configurablePlugin(fake: FakeServer, pluginId: string): FakePlugin & { Configuration: Obj } {
  const plugin = fake.db.plugins
    .filter((candidate) => candidate.Id === pluginId)
    .sort((a, b) => compareVersions(b.Version, a.Version))[0];
  if (!plugin || !plugin.Loaded || !plugin.Configuration) throw notFound();
  return plugin as FakePlugin & { Configuration: Obj };
}

function pluginVersion(fake: FakeServer, params: Record<string, string>): FakePlugin {
  const version = params.version ?? '';
  // The route binds a System.Version, which needs two to four numbers.
  if (!/^\d+(\.\d+){1,3}$/.test(version)) throw validationError({ version: [`The value '${version}' is not valid.`] });
  const plugin = fake.db.plugins.find(
    (candidate) => candidate.Id === params.pluginId && compareVersions(candidate.Version, version) === 0,
  );
  if (!plugin) throw notFound();
  return plugin;
}

function dotnetTypeOf(value: unknown): string {
  if (typeof value === 'boolean') return 'System.Boolean';
  if (typeof value === 'number') return Number.isInteger(value) ? 'System.Int32' : 'System.Double';
  return 'System.String';
}

/** Deserializes a plugin configuration like PluginsController.UpdatePluginConfiguration. */
function readPluginConfiguration(fake: FakeServer, plugin: FakePlugin, raw: Buffer): Obj | undefined {
  const text = raw.toString('utf8');
  if (text.trim() === '') {
    throw thrown(
      'JsonException',
      'The input does not contain any JSON tokens. Expected the input to start with a valid JSON token, while reading a value. Path: $ | LineNumber: 0 | BytePositionInLine: 0.',
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw thrown('JsonException', `'${text.trim()[0] ?? ''}' is an invalid start of a value. Path: $ | LineNumber: 0 | BytePositionInLine: 0.`);
  }
  if (value === null) return undefined;
  const typeName = `Jellyfin.Plugin.${plugin.Name.replace(/[^A-Za-z0-9]/g, '')}.Configuration.PluginConfiguration`;
  if (!isPlainObject(value)) {
    throw thrown('JsonException', `The JSON value could not be converted to ${typeName}. Path: $ | LineNumber: 0 | BytePositionInLine: 1.`);
  }
  const defaults: Obj = plugin.Defaults ?? {};
  const next = clone(defaults);
  for (const [key, item] of Object.entries(value)) {
    const match = Object.keys(defaults).find((name) => name.toLowerCase() === key.toLowerCase());
    if (match === undefined) {
      fake.note(`POST /Plugins/{pluginId}/Configuration: ${key} is not a setting of ${plugin.Name}; Jellyfin ignores it`);
      continue;
    }
    const expected: unknown = defaults[match];
    const fail = (): never => {
      throw thrown(
        'JsonException',
        `The JSON value could not be converted to ${dotnetTypeOf(expected)}. Path: $.${key} | LineNumber: 0 | BytePositionInLine: 0.`,
      );
    };
    if (item === null) {
      if (typeof expected !== 'string') fail();
      next[match] = null;
    } else if (typeof expected === 'number' && typeof item === 'string' && item.trim() !== '' && Number.isFinite(Number(item))) {
      next[match] = Number(item);
    } else if (typeof item !== typeof expected) {
      fail();
    } else {
      next[match] = clone(item);
    }
  }
  return next;
}

function packageSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

function versionInfo(pkg: CatalogPackage, version: CatalogVersion, repository: Obj): Obj {
  const slug = packageSlug(pkg.name);
  return {
    version: version.version,
    VersionNumber: version.version,
    changelog: version.changelog,
    targetAbi: version.targetAbi,
    sourceUrl: `https://repo.jellyfin.org/files/plugin/${slug}/${slug}_${version.version}.zip`,
    checksum: md5(`${pkg.guid}:${version.version}`),
    timestamp: version.timestamp,
    repositoryName: String(repository.Name ?? 'Unnamed Repo'),
    repositoryUrl: String(repository.Url ?? ''),
  };
}

/** InstallationManager.GetAvailablePackages: only the stable repository answers. */
function availablePackages(fake: FakeServer): Obj[] {
  const result: Obj[] = [];
  const repositories: unknown[] = Array.isArray(fake.db.config.PluginRepositories) ? fake.db.config.PluginRepositories : [];
  for (const repository of repositories) {
    if (!isPlainObject(repository) || repository.Enabled === false || typeof repository.Url !== 'string') continue;
    if (repository.Url.toLowerCase() !== STABLE_REPO_URL.toLowerCase()) {
      let host = repository.Url;
      try {
        host = new URL(repository.Url).host;
      } catch {
        // keep the raw value
      }
      fake.log(
        'ERR',
        INSTALLATION_MANAGER,
        `An error occurred while accessing the plugin manifest: ${String(repository.Name ?? 'Unnamed Repo')} - ${repository.Url}`,
        [
          `System.Net.Http.HttpRequestException: Name or service not known (${host}:443)`,
          '   at System.Net.Http.HttpConnectionPool.ConnectToTcpHostAsync(String host, Int32 port, HttpRequestMessage initialRequest, Boolean async, CancellationToken cancellationToken)',
        ],
      );
      continue;
    }
    for (const pkg of CATALOG) {
      if (result.some((existing) => existing.guid === pkg.guid)) continue;
      const versions = pkg.versions
        .filter((version) => compareVersions(version.targetAbi, FAKE_ASSEMBLY_VERSION) <= 0)
        .map((version) => versionInfo(pkg, version, repository));
      if (versions.length === 0) continue;
      result.push({
        name: pkg.name,
        overview: pkg.overview,
        owner: pkg.owner,
        category: pkg.category,
        guid: pkg.guid,
        versions,
      });
    }
  }
  return result.sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

/** System.Version.Parse, which the package controller calls on the version parameter. */
function parseVersion(value: string): string {
  const parts = value.split('.');
  if (parts.length < 2 || parts.length > 4) {
    throw thrown('ArgumentException', "Version string portion was too short or too long. (Parameter 'input')");
  }
  const bad = parts.find((part) => !/^\s*\d+\s*$/.test(part));
  if (bad !== undefined) throw thrown('FormatException', `The input string '${bad}' was not in a correct format.`);
  return parts.map((part) => String(Number(part))).join('.');
}

function installPackage(fake: FakeServer, pkg: Obj, version: Obj): void {
  const existing = fake.db.plugins.find((plugin) => plugin.Id === pkg.guid);
  const plugin: FakePlugin = existing ?? {
    Id: String(pkg.guid),
    Name: String(pkg.name),
    Version: String(version.version),
    Description: String(pkg.overview),
    Bundled: false,
    CanUninstall: true,
    HasImage: false,
    Status: 'Restart',
    Loaded: false,
  };
  plugin.Version = String(version.version);
  plugin.Status = 'Restart';
  plugin.CanUninstall = true;
  plugin.ConfigurationFileName = `Jellyfin.Plugin.${String(pkg.name).replace(/[^A-Za-z0-9]/g, '')}.xml`;
  plugin.Defaults = clone(INSTALLED_PLUGIN_DEFAULTS);
  plugin.Configuration ??= clone(INSTALLED_PLUGIN_DEFAULTS);
  if (!existing) fake.db.plugins.push(plugin);
  fake.pendingRestart = true;
  fake.completedInstallations.push({
    Guid: pkg.guid,
    Name: pkg.name,
    Version: version.version,
    Changelog: version.changelog,
    SourceUrl: version.sourceUrl,
    Checksum: version.checksum,
    PackageInfo: clone(pkg),
  });
  fake.addActivity({ Name: `${String(pkg.name)} was installed`, Type: 'PluginInstalled', ShortOverview: `Version ${String(version.version)}` });
  fake.log('INF', INSTALLATION_MANAGER, `Package ${String(pkg.name)} ${String(version.version)} installed successfully.`);
}

function backupByName(fake: FakeServer, given: unknown): { manifest: Obj; db: unknown } | undefined {
  if (typeof given !== 'string') return undefined;
  const name = path.posix.basename(given.replaceAll('\\', '/'));
  return fake.backups.find((backup) => path.posix.basename(String(backup.manifest.Path)) === name);
}

// ---------------------------------------------------------------------------------------------
// Named configurations

function namedKey(key: string): string {
  const match = Object.keys(NAMED_SCHEMAS).find((name) => name.toLowerCase() === key.toLowerCase());
  if (match === undefined) throw thrown('ResourceNotFoundException', `Configuration with key ${key} not found.`);
  return match;
}

function activityQuery(call: Call): Obj {
  const { fake, query } = call;
  const contains = (value: unknown, wanted: unknown): boolean =>
    typeof wanted !== 'string' || (typeof value === 'string' && value.toLowerCase().includes(wanted.toLowerCase()));
  const userName = (userId: string): string | undefined => fake.userById(userId)?.Name;
  let entries = fake.db.activity.filter(
    (entry) =>
      contains(entry.Name, query.name) &&
      contains(entry.Overview, query.overview) &&
      contains(entry.ShortOverview, query.shortOverview) &&
      contains(entry.Type, query.type) &&
      contains(userName(entry.UserId), query.username) &&
      (query.itemId === undefined || entry.ItemId === query.itemId) &&
      (query.severity === undefined || entry.Severity === query.severity) &&
      (query.hasUserId === undefined || (entry.UserId !== ZERO_ID) === query.hasUserId) &&
      (query.minDate === undefined || entry.Date >= String(query.minDate)) &&
      (query.maxDate === undefined || entry.Date <= String(query.maxDate)),
  );
  const sortBy = asStrings(query.sortBy);
  const sortOrder = asStrings(query.sortOrder);
  if (sortBy.length === 0) {
    entries = entries.sort((a, b) => b.Date.localeCompare(a.Date) || b.Id - a.Id);
  } else {
    const key = (entry: (typeof entries)[number], by: string): unknown => {
      switch (by) {
        case 'Overiew':
          return entry.Overview;
        case 'Username':
          return userName(entry.UserId);
        case 'LogSeverity':
          return ['Trace', 'Debug', 'Information', 'Warning', 'Error', 'Critical', 'None'].indexOf(entry.Severity);
        case 'DateCreated':
          return entry.Date;
        default:
          return (entry as unknown as Obj)[by];
      }
    };
    entries = entries.sort((a, b) => {
      for (let index = 0; index < sortBy.length; index++) {
        const by = sortBy[index] ?? 'DateCreated';
        const result = compareValues(key(a, by), key(b, by));
        if (result !== 0) return (sortOrder[index] ?? 'Ascending') === 'Descending' ? -result : result;
      }
      return 0;
    });
  }
  const start = typeof query.startIndex === 'number' ? Math.max(0, query.startIndex) : 0;
  const limit = typeof query.limit === 'number' ? Math.max(0, query.limit) : undefined;
  const page = entries.slice(start, limit === undefined ? undefined : start + limit);
  return { Items: page.map((entry) => clone(entry)), TotalRecordCount: entries.length, StartIndex: start };
}

// ---------------------------------------------------------------------------------------------

export const HANDLERS: Record<string, Handler> = {
  // System
  'GET /System/Info/Public': ({ fake }) => publicInfo(fake),

  'GET /System/Info': ({ fake }) => ({
    ...publicInfo(fake),
    OperatingSystemDisplayName: 'Linux',
    HasPendingRestart: fake.pendingRestart,
    IsShuttingDown: false,
    SupportsLibraryMonitor: true,
    WebSocketPortNumber: 8096,
    CompletedInstallations: clone(fake.completedInstallations),
    CanSelfRestart: true,
    CanLaunchWebBrowser: false,
    ProgramDataPath: '/config',
    WebPath: '/jellyfin/jellyfin-web',
    ItemsByNamePath: '/config/metadata',
    CachePath: '/cache',
    LogPath: '/config/log',
    InternalMetadataPath: '/config/metadata',
    TranscodingTempPath: '/cache/transcodes',
    CastReceiverApplications: clone(fake.db.config.CastReceiverApplications ?? []),
    HasUpdateAvailable: false,
    SystemArchitecture: 'X64',
  }),

  'GET /System/Info/Storage': ({ fake }) => {
    const folder = (folderPath: string): Obj => ({
      Path: folderPath,
      FreeSpace: 536870912000,
      UsedSpace: fake.usedSpace(folderPath),
    });
    return {
      ProgramDataFolder: folder('/config'),
      WebFolder: folder('/jellyfin/jellyfin-web'),
      ImageCacheFolder: folder('/cache/images'),
      CacheFolder: folder('/cache'),
      LogFolder: folder('/config/log'),
      InternalMetadataFolder: folder('/config/metadata'),
      TranscodingTempFolder: folder('/cache/transcodes'),
      Libraries: fake.db.libraries
        .filter((library) => fake.isLive(library))
        .map((library) => ({ Id: library.ItemId, Name: library.Name, Folders: [...library.Locations].sort().map(folder) })),
    };
  },

  'GET /System/Configuration': ({ fake }) => clone(fake.db.config),

  'POST /System/Configuration': ({ fake, body }) => {
    const next = materialize(body, ref('ServerConfiguration'), SERVER_CONFIG_DEFAULTS) as Obj;
    const newPath = asString(next.MetadataPath);
    if (newPath !== undefined && newPath.trim() !== '' && newPath !== fake.db.config.MetadataPath && !fake.isDir(newPath)) {
      throw thrown('DirectoryNotFoundException', `${newPath} does not exist.`);
    }
    const wasCompleted = fake.db.config.IsStartupWizardCompleted === true;
    fake.db.config = next;
    if ((next.IsStartupWizardCompleted === true) !== wasCompleted) fake.queueLibraryScan();
    return undefined;
  },

  'GET /System/Configuration/{key}': ({ fake, params }) => clone(fake.db.named[namedKey(params.key ?? '')] ?? {}),

  'POST /System/Configuration/{key}': ({ fake, params, body }) => {
    const key = namedKey(params.key ?? '');
    const schemaName = NAMED_SCHEMAS[key] ?? '';
    const findings = newFindings();
    validate(body, ref(schemaName), '$', findings);
    // Deserialize() reports conversion errors only; [Required] is an MVC check.
    for (const [, messages] of Object.entries(findings.errors)) {
      const conversion = messages.find((message) => message.startsWith('The JSON value could not be converted'));
      if (conversion !== undefined) throw thrown('JsonException', conversion);
    }
    for (const note of findings.notes) fake.note(`POST /System/Configuration/${key}: ${note}`);
    if (body === null || body === undefined) throw thrown('ArgumentException', "Body doesn't contain a valid configuration");
    fake.db.named[key] = materialize(body, ref(schemaName), NAMED_DEFAULTS[key]) as Obj;
    return undefined;
  },

  'POST /System/Restart': ({ fake }) => {
    fake.scheduleRestart();
    return undefined;
  },

  'GET /System/Logs': ({ fake }) =>
    [...fake.logFiles.values()]
      .sort((a, b) => b.modified.localeCompare(a.modified) || b.created.localeCompare(a.created) || a.name.localeCompare(b.name))
      .map((file) => ({ DateCreated: file.created, DateModified: file.modified, Size: file.size, Name: file.name })),

  'GET /System/Logs/Log': ({ fake, query }) => {
    const wanted = String(query.name).toLowerCase();
    const file = [...fake.logFiles.values()].find((candidate) => candidate.name.toLowerCase() === wanted);
    if (!file) throw jsonError(404, 'Log file not found.');
    return new Raw(200, file.lines.map((line) => `${line}\n`).join(''), 'text/plain; charset=utf-8');
  },

  'GET /System/ActivityLog/Entries': (call) => activityQuery(call),

  // Startup wizard
  'GET /Startup/User': ({ fake }) => {
    const user = fake.db.users[0];
    if (!user) throw thrown('InvalidOperationException', 'Sequence contains no elements');
    // StartupController.GetFirstUser fills in the name only.
    return { Name: user.Name };
  },

  'POST /Startup/User': ({ fake, body }) => {
    const user = fake.db.users[0];
    if (!user) throw notFound();
    if (user.Password !== '') throw forbid();
    if (!isPlainObject(body)) nullReference();
    const password = asString(getCI(body, 'Password'));
    if (password === undefined || password.trim() === '') throw jsonError(400, 'Password must not be empty');
    // StartupController.UpdateStartupUser renames only when a name is given that differs
    // (ignoring case).
    const name = asString(getCI(body, 'Name'));
    if (name !== undefined && name.toLowerCase() !== user.Name.toLowerCase()) renameUser(fake, user, name);
    changePassword(fake, user, password);
    return undefined;
  },

  'POST /Startup/Complete': ({ fake }) => {
    const wasCompleted = fake.db.config.IsStartupWizardCompleted === true;
    fake.db.config.IsStartupWizardCompleted = true;
    // LibraryManager.ConfigurationUpdated queues a library scan when the wizard flag changes.
    if (!wasCompleted) fake.queueLibraryScan();
    return undefined;
  },

  // Authentication and sessions
  'POST /Users/AuthenticateByName': (call) => {
    try {
      return login(call);
    } catch (error) {
      // UserController adds the client address to SecurityException messages.
      if (error instanceof Error && 'exception' in error && error.exception === 'SecurityException') {
        throw thrown('SecurityException', `[${IP}] ${error.message}`);
      }
      throw error;
    }
  },

  'POST /Sessions/Logout': ({ fake, auth }) => {
    if (auth.session) fake.endSession(auth.session);
    return undefined;
  },

  'GET /Sessions': ({ fake, query, auth }) => {
    if (query.controllableByUserId !== undefined) return [];
    let devices = fake.db.devices.slice();
    const deviceId = asString(query.deviceId);
    if (deviceId !== undefined) devices = devices.filter((device) => device.DeviceId.toLowerCase() === deviceId.toLowerCase());
    if (typeof query.activeWithinSeconds === 'number') {
      const cutoff = Date.now() - query.activeWithinSeconds * 1000;
      devices = devices.filter((device) => Date.parse(device.DateLastActivity) >= cutoff);
    }
    const caller = auth.user;
    if (caller && !auth.isAdmin) devices = devices.filter((device) => device.UserId === caller.Id);
    return devices.map((device) => sessionDto(device, fake.userById(device.UserId)));
  },

  'GET /Auth/Keys': ({ fake }) => {
    const items = fake.db.apiKeys.map((key) => ({
      Id: 0,
      AccessToken: key.AccessToken,
      DeviceId: '',
      AppName: key.Name,
      AppVersion: '',
      DeviceName: '',
      UserId: ZERO_ID,
      IsActive: false,
      DateCreated: key.DateCreated,
      DateLastActivity: MIN_DATE,
    }));
    return { Items: items, TotalRecordCount: items.length, StartIndex: 0 };
  },

  'POST /Auth/Keys': ({ fake, query }) => {
    const now = nowIso();
    const token = newHex(16);
    fake.db.apiKeys.push({ AccessToken: token, Name: String(query.app), DateCreated: now, DateLastActivity: now });
    fake.issuedTokens.add(token);
    return undefined;
  },

  'DELETE /Auth/Keys/{key}': ({ fake, params }) => {
    fake.db.apiKeys = fake.db.apiKeys.filter((key) => key.AccessToken !== params.key);
    return undefined;
  },

  // Users
  'GET /Users': ({ fake, query }) =>
    fake.db.users
      .filter((user) => query.isDisabled === undefined || isDisabled(user) === query.isDisabled)
      .filter((user) => query.isHidden === undefined || (user.Policy.IsHidden === true) === query.isHidden)
      .sort(byName)
      .map(userDto),

  'POST /Users': (call) => {
    const { fake, body } = call;
    const { user } = requestUser(call);
    if (!user) throw jsonError(404, 'User not found');
    const name = getCI(body, 'Name');
    if (name !== user.Name) renameUser(fake, user, name);
    const configuration = getCI(body, 'Configuration');
    if (!isPlainObject(configuration)) nullReference();
    user.Configuration = materialize(configuration, ref('UserConfiguration'), USER_CONFIGURATION_BASE) as Obj;
    return undefined;
  },

  'GET /Users/{userId}': ({ fake, params }) => {
    const user = fake.userById(params.userId ?? '');
    if (!user) throw jsonError(404, 'User not found');
    return userDto(user);
  },

  'DELETE /Users/{userId}': ({ fake, params }) => {
    const user = fake.userById(params.userId ?? '');
    if (!user) throw jsonError(404, 'User not found');
    fake.revokeUserTokens(user.Id);
    if (fake.db.users.length === 1) {
      throw thrown(
        'InvalidOperationException',
        `The user '${user.Name}' cannot be deleted because there must be at least one user in the system.`,
      );
    }
    if (isAdmin(user) && fake.db.users.filter(isAdmin).length === 1) {
      throw thrown(
        'ArgumentException',
        `The user '${user.Name}' cannot be deleted because there must be at least one admin user in the system. (Parameter 'userId')`,
      );
    }
    fake.db.users = fake.db.users.filter((candidate) => candidate !== user);
    fake.addActivity({ Name: `User ${user.Name} has been deleted`, Type: 'UserDeleted', UserId: user.Id });
    return undefined;
  },

  'POST /Users/New': ({ fake, body }) => {
    const name = checkUserName(getCI(body, 'Name'));
    if (fake.db.users.some((user) => user.Name.toLowerCase() === name.toLowerCase())) {
      throw thrown('ArgumentException', `A user with the name '${name}' already exists.`);
    }
    const user = fake.createUser(name);
    fake.addActivity({ Name: `User ${user.Name} has been created`, Type: 'UserCreated', UserId: user.Id });
    const password = getCI(body, 'Password');
    if (typeof password === 'string') changePassword(fake, user, password);
    return userDto(user);
  },

  'POST /Users/{userId}/Policy': ({ fake, params, body, auth }) => {
    const user = fake.userById(params.userId ?? '');
    if (!user) throw notFound();
    const policy = materialize(body, ref('UserPolicy'), USER_POLICY_BASE) as Obj;
    if (policy.IsAdministrator !== true && isAdmin(user) && fake.db.users.filter(isAdmin).length === 1) {
      throw jsonError(403, 'There must be at least one user in the system with administrative access.');
    }
    if (policy.IsDisabled === true && isAdmin(user)) throw jsonError(403, 'Administrators cannot be disabled.');
    if (policy.IsDisabled === true && !isDisabled(user)) {
      if (fake.db.users.filter((candidate) => !isDisabled(candidate)).length === 1) {
        throw jsonError(403, 'There must be at least one enabled user in the system.');
      }
      fake.revokeUserTokens(user.Id, auth.token);
    }
    user.Policy = policy;
    return undefined;
  },

  'POST /Users/Configuration': (call) => {
    const { user } = requestUser(call);
    if (!user) {
      throw thrown('ResourceNotFoundException', "Exception of type 'MediaBrowser.Common.Extensions.ResourceNotFoundException' was thrown.");
    }
    user.Configuration = materialize(call.body, ref('UserConfiguration'), USER_CONFIGURATION_BASE) as Obj;
    return undefined;
  },

  'POST /Users/Password': (call) => {
    const { fake, body, auth } = call;
    const { id, user } = requestUser(call);
    if (!user) throw jsonError(404, 'User not found');
    if (getCI(body, 'ResetPassword') === true) {
      changePassword(fake, user, '');
      return undefined;
    }
    const changingOwn = auth.user !== undefined && auth.user.Id === id;
    if (!auth.isAdmin || changingOwn) {
      const current = asString(getCI(body, 'CurrentPw')) ?? '';
      if (!authenticateUser(fake, user.Name, current, false)) throw jsonError(403, 'Invalid user or password entered.');
    }
    changePassword(fake, user, asString(getCI(body, 'NewPw')) ?? '');
    fake.revokeUserTokens(user.Id, auth.token);
    return undefined;
  },

  // Libraries
  // LibraryManager.GetVirtualFolders lists the folders in directory order, which on Linux is no
  // particular order. The fake uses a hash order so that clients cannot rely on any.
  'GET /Library/VirtualFolders': ({ fake }) =>
    fake.db.libraries
      .map((library) => ({ library, key: md5(`order:${library.Name}`) }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map(({ library }) => virtualFolder(fake, library)),

  'POST /Library/VirtualFolders': ({ fake, query, body }) => {
    const rawName = asString(query.name);
    if (rawName === undefined || rawName.trim() === '') throw argNull('name');
    const given = getCI(body, 'LibraryOptions');
    const options = (isPlainObject(given) ? materialize(given, ref('LibraryOptions'), LIBRARY_OPTIONS_BASE) : newLibraryOptions()) as Obj;
    const paths = asStrings(query.paths);
    if (paths.length > 0) options.PathInfos = paths.map((value) => ({ Path: value }));
    const original = validFilename(rawName);
    let name = original;
    for (let count = 2; fake.libraryByName(name); count++) name = `${original}${count}`;
    const infos: unknown[] = Array.isArray(options.PathInfos) ? options.PathInfos : [];
    for (const info of infos) {
      const infoPath = asString(getCI(info, 'Path'));
      if (infoPath === undefined || !fake.isDir(infoPath)) {
        throw thrown('ArgumentException', `The specified path does not exist: ${infoPath ?? ''}.`);
      }
    }
    const library = fake.addLibrary(name, asString(query.collectionType), options);
    for (const info of infos) {
      const infoPath = asString(getCI(info, 'Path')) ?? '';
      library.Locations.push(infoPath);
    }
    // LibraryManager.AddVirtualFolder always validates the folders; its scan is skipped while
    // another one runs.
    fake.validateLibraries();
    if (query.refreshLibrary === true) fake.startScanInBackground();
    return undefined;
  },

  'DELETE /Library/VirtualFolders': ({ fake, query }) => {
    const name = asString(query.name);
    if (name === undefined || name.trim() === '') throw argNull('name');
    const library = fake.libraryByName(name);
    if (!library) throw thrown('FileNotFoundException', 'The media folder does not exist');
    fake.removeLibrary(library);
    if (query.refreshLibrary === true) {
      fake.validateLibraries();
      fake.startScanInBackground();
    }
    return undefined;
  },

  'POST /Library/VirtualFolders/Name': ({ fake, query }) => {
    const name = asString(query.name);
    const newName = asString(query.newName);
    if (name === undefined || name.trim() === '') throw argNull('name');
    if (newName === undefined || newName.trim() === '') throw argNull('newName');
    // FileSystemHelper.GetChildPath: a single path segment inside the libraries root.
    if (newName.includes('\0') || newName.includes('/') || newName === '.' || newName === '..') {
      throw jsonError(400, 'The new name is not a valid library name.');
    }
    const library = fake.libraryByName(name);
    if (!library) throw jsonError(404, 'The media collection does not exist.');
    if (name.toLowerCase() !== newName.toLowerCase() && fake.libraryByName(newName)) {
      throw jsonError(409, `The media library already exists at ${USER_VIEWS}/${newName}.`);
    }
    fake.renameLibrary(library, newName);
    // Without refreshLibrary nothing validates the folders, so the renamed library has no
    // CollectionFolder (no ItemId or LibraryOptions) until something else does.
    if (query.refreshLibrary === true) fake.refreshAfterRename(library);
    return undefined;
  },

  'POST /Library/VirtualFolders/Paths': ({ fake, query, body }) => {
    try {
      const pathInfo = getCI(body, 'PathInfo');
      const direct = getCI(body, 'Path');
      let mediaPath: unknown;
      if (isPlainObject(pathInfo)) mediaPath = getCI(pathInfo, 'Path');
      else if (typeof direct === 'string') mediaPath = direct;
      else throw thrown('ArgumentException', "PathInfo and Path can't both be null.");
      addMediaPath(fake, String(getCI(body, 'Name')), mediaPath);
    } finally {
      // The controller queues the scan in a finally block, so even a failed request queues one.
      if (query.refreshLibrary === true) fake.queueLibraryScan();
    }
    return undefined;
  },

  'DELETE /Library/VirtualFolders/Paths': ({ fake, query }) => {
    const name = requireText(query.name, 'name');
    const mediaPath = requireText(query.path, 'path');
    try {
      const library = fake.libraryByName(name);
      if (!library) throw thrown('FileNotFoundException', `The media collection ${name} does not exist`);
      const index = library.Locations.findIndex((location) => location.toLowerCase() === mediaPath.toLowerCase());
      if (index >= 0) library.Locations.splice(index, 1);
      const infos: unknown[] = Array.isArray(library.LibraryOptions.PathInfos) ? library.LibraryOptions.PathInfos : [];
      library.LibraryOptions.PathInfos = infos.filter((info) => getCI(info, 'Path') !== mediaPath);
    } finally {
      if (query.refreshLibrary === true) fake.queueLibraryScan();
    }
    return undefined;
  },

  'POST /Library/VirtualFolders/LibraryOptions': ({ fake, body }) => {
    if (!isPlainObject(body)) nullReference();
    const id = asString(getCI(body, 'Id')) ?? ZERO_ID;
    if (id === ZERO_ID) throw thrown('ArgumentException', "Guid can't be empty (Parameter 'id')");
    const library = fake.liveLibraryById(id);
    if (!library) throw notFound();
    const options = getCI(body, 'LibraryOptions');
    if (!isPlainObject(options)) nullReference();
    const next = materialize(options, ref('LibraryOptions'), LIBRARY_OPTIONS_BASE) as Obj;
    const infoPaths = (Array.isArray(next.PathInfos) ? next.PathInfos : []).map((info: unknown) => String(getCI(info, 'Path') ?? ''));
    if (!samePaths(infoPaths, library.Locations)) {
      fake.note(
        `POST /Library/VirtualFolders/LibraryOptions: PathInfos [${infoPaths.join(', ')}] differ from the library folders ` +
          `[${library.Locations.join(', ')}]; Jellyfin stores them as sent`,
      );
    }
    library.LibraryOptions = next;
    return undefined;
  },

  'GET /Libraries/AvailableOptions': ({ fake, query }) => availableOptions(fake, query.libraryContentType, query.isNewLibrary === true),

  // Environment
  'POST /Environment/ValidatePath': ({ fake, body }) => {
    const target = asString(getCI(body, 'Path'));
    const isFile = getCI(body, 'IsFile');
    if (isFile === true) {
      if (target === undefined || !fake.isFile(target)) throw jsonError(404, 'File not found');
    } else if (isFile === false) {
      if (target === undefined || !fake.isDir(target)) throw jsonError(404, 'File not found');
    } else {
      if (target === undefined || (!fake.isFile(target) && !fake.isDir(target))) throw jsonError(404, 'Path not found');
      if (getCI(body, 'ValidateWritable') === true && fake.isFile(target)) {
        throw thrown('IOException', `Not a directory : '${normalizePath(target)}/${newHex(16)}'`);
      }
    }
    return undefined;
  },

  'GET /Environment/DirectoryContents': ({ fake, query }) => {
    const raw = String(query.path);
    // EnvironmentController answers a bare UNC host (\\server) with an empty list.
    if (raw.startsWith('\\\\') && raw.lastIndexOf('\\') === 1) return [];
    const directory = normalizePath(raw);
    if (fake.isFile(directory)) throw thrown('IOException', `Not a directory : '${directory}'`);
    if (!fake.isDir(directory)) throw thrown('DirectoryNotFoundException', `Could not find a part of the path '${directory}'.`);
    return fake
      .children(directory)
      .filter((child) => (fake.isDir(child) ? query.includeDirectories === true : query.includeFiles === true))
      .map((child) => ({ Name: path.posix.basename(child), Path: child, Type: fake.isDir(child) ? 'Directory' : 'File' }));
  },

  'GET /Environment/Drives': () =>
    ['/', '/cache', '/config', '/media'].map((drive) => ({ Name: drive, Path: drive, Type: 'Directory' })),

  // Items
  'GET /Items': (call) => queryItems(call),

  'GET /Items/{itemId}': (call) => {
    const { fake, params } = call;
    const { id, user } = requestUser(call);
    if (id !== undefined && !user) {
      throw thrown('ResourceNotFoundException', "Exception of type 'MediaBrowser.Common.Extensions.ResourceNotFoundException' was thrown.");
    }
    const options: DtoOptions = { fields: 'all', user, images: true, userData: true };
    const item = fake.db.items.find((candidate) => candidate.Id === params.itemId);
    if (item) return itemDto(item, options);
    const library = fake.liveLibraryById(params.itemId ?? '');
    if (library) return folderDto(fake, library, options);
    throw notFound();
  },

  'POST /Items/{itemId}': ({ fake, params, body }) => {
    const item = fake.db.items.find((candidate) => candidate.Id === params.itemId);
    if (!item) {
      if (fake.liveLibraryById(params.itemId ?? '')) {
        fake.note('POST /Items/{itemId}: the fake does not keep metadata for library folders');
        return undefined;
      }
      throw notFound();
    }
    if (!isPlainObject(body)) nullReference();
    updateItem(item, body);
    return undefined;
  },

  'POST /Items/{itemId}/Refresh': ({ fake, params }) => {
    const library = fake.liveLibraryById(params.itemId ?? '');
    if (library) {
      fake.scanLibraries([library]);
      return undefined;
    }
    const item = fake.db.items.find((candidate) => candidate.Id === params.itemId);
    if (!item) throw notFound();
    item.DateLastRefreshed = nowIso();
    return undefined;
  },

  'GET /Items/Counts': (call) => {
    const { fake, query } = call;
    // RequestHelpers.GetUserId can forbid; an unknown user just counts everything.
    requestUser(call);
    const items = query.isFavorite === true ? [] : fake.db.items;
    const count = (type: string): number => items.filter((item) => item.Type === type).length;
    // LibraryController.GetItemCounts fills only these; ArtistCount, ProgramCount, TrailerCount
    // and ItemCount stay 0.
    return {
      MovieCount: count('Movie'),
      SeriesCount: count('Series'),
      EpisodeCount: count('Episode'),
      ArtistCount: 0,
      ProgramCount: 0,
      TrailerCount: 0,
      SongCount: count('Audio'),
      AlbumCount: count('MusicAlbum'),
      MusicVideoCount: count('MusicVideo'),
      BoxSetCount: count('BoxSet'),
      BookCount: count('Book'),
      ItemCount: 0,
    };
  },

  'POST /Items/RemoteSearch/Movie': ({ body }) => {
    const info = getCI(body, 'SearchInfo');
    const name = asString(getCI(info, 'Name')) ?? '';
    const tmdb = getCI(getCI(info, 'ProviderIds'), 'Tmdb');
    return /sample/i.test(name) || tmdb === '999999' ? [clone(SAMPLE_RESULT)] : [];
  },

  'POST /Items/RemoteSearch/Series': () => [],

  'POST /Items/RemoteSearch/Apply/{itemId}': ({ fake, params, body }) => {
    const item = fake.db.items.find((candidate) => candidate.Id === params.itemId);
    if (!item) throw notFound();
    const providerIds = getCI(body, 'ProviderIds');
    item.ProviderIds = isPlainObject(providerIds) ? clone(providerIds) : {};
    const name = asString(getCI(body, 'Name'));
    if (name) item.Name = name;
    const overview = asString(getCI(body, 'Overview'));
    if (overview) item.Overview = overview;
    const year = numberOrUndefined(getCI(body, 'ProductionYear'));
    if (year !== undefined) item.ProductionYear = year;
    const premiere = dateOrUndefined(getCI(body, 'PremiereDate'));
    if (premiere !== undefined) item.PremiereDate = premiere;
    item.DateLastRefreshed = nowIso();
    item.DateLastSaved = nowIso();
    fake.log('INF', 'Jellyfin.Api.Controllers.ItemLookupController', `Setting provider id's to item ${item.Id}-${item.Name}`);
    return undefined;
  },

  // Scheduled tasks
  'GET /ScheduledTasks': ({ fake, query }) => {
    if (query.isEnabled === false) return [];
    return fake.db.tasks
      .filter((task) => query.isHidden === undefined || task.IsHidden === query.isHidden)
      .sort(byName)
      .map((task) => fake.taskInfo(task));
  },

  'GET /ScheduledTasks/{taskId}': ({ fake, params }) => fake.taskInfo(findTask(fake, params.taskId ?? '')),

  // TaskManager.Execute: no queueing; starting a running task fails in the background and the
  // request still returns 204.
  'POST /ScheduledTasks/Running/{taskId}': ({ fake, params }) => {
    fake.executeTask(findTask(fake, params.taskId ?? ''));
    return undefined;
  },

  'DELETE /ScheduledTasks/Running/{taskId}': ({ fake, params }) => {
    const task = findTask(fake, params.taskId ?? '');
    // ScheduledTaskWorker.Cancel
    if (fake.taskInfo(task).State !== 'Running') {
      throw thrown('InvalidOperationException', 'Cannot cancel a Task unless it is in the Running state.');
    }
    fake.cancelTask(task);
    return undefined;
  },

  'POST /ScheduledTasks/{taskId}/Triggers': ({ fake, params, body }) => {
    const task = findTask(fake, params.taskId ?? '');
    const triggers = materialize(body, { type: 'array', items: ref('TaskTriggerInfo') });
    const list: unknown[] = Array.isArray(triggers) ? triggers : [];
    // ScheduledTaskWorker.Triggers drops null entries.
    task.Triggers = list
      .filter((trigger) => isPlainObject(trigger))
      .map(checkTrigger)
      .map((trigger) => stripNulls(trigger));
    return undefined;
  },

  // Plugins
  'GET /Plugins': ({ fake }) => fake.db.plugins.slice().sort(byName).map(pluginInfo),

  'GET /Plugins/{pluginId}/Configuration': ({ fake, params }) => clone(configurablePlugin(fake, params.pluginId ?? '').Configuration),

  'POST /Plugins/{pluginId}/Configuration': ({ fake, params, rawBody }) => {
    const plugin = configurablePlugin(fake, params.pluginId ?? '');
    const next = readPluginConfiguration(fake, plugin, rawBody);
    if (next !== undefined) plugin.Configuration = next;
    return undefined;
  },

  'POST /Plugins/{pluginId}/{version}/Enable': ({ fake, params }) => {
    const plugin = pluginVersion(fake, params);
    if (!plugin.Bundled && plugin.Status !== 'Active') {
      plugin.Status = 'Active';
      fake.pendingRestart = true;
    }
    return undefined;
  },

  'POST /Plugins/{pluginId}/{version}/Disable': ({ fake, params }) => {
    const plugin = pluginVersion(fake, params);
    if (!plugin.Bundled && plugin.Status !== 'Disabled') {
      plugin.Status = 'Disabled';
      fake.pendingRestart = true;
    }
    return undefined;
  },

  'DELETE /Plugins/{pluginId}/{version}': ({ fake, params }) => {
    const plugin = pluginVersion(fake, params);
    if (!plugin.CanUninstall) {
      fake.log('WRN', INSTALLATION_MANAGER, `Attempt to delete non removable plugin ${plugin.Name}, ignoring request`);
      return undefined;
    }
    fake.db.plugins = fake.db.plugins.filter((candidate) => candidate !== plugin);
    fake.pendingRestart = true;
    fake.addActivity({ Name: `${plugin.Name} was uninstalled`, Type: 'PluginUninstalled' });
    fake.log('INF', PLUGIN_MANAGER, `Deleted plugin ${plugin.Name} ${plugin.Version}`);
    return undefined;
  },

  // Packages and repositories
  'GET /Packages': ({ fake }) => availablePackages(fake),

  'POST /Packages/Installed/{name}': ({ fake, params, query }) => {
    let packages = availablePackages(fake);
    const repositoryUrl = asString(query.repositoryUrl);
    if (repositoryUrl !== undefined) {
      packages = packages.filter((pkg) =>
        (pkg.versions as Obj[]).some((version) => String(version.repositoryUrl).toLowerCase() === repositoryUrl.toLowerCase()),
      );
    }
    const wanted = asString(query.version);
    const specific = wanted === undefined ? undefined : parseVersion(wanted);
    const guid = asString(query.assemblyGuid);
    const name = (params.name ?? '').toLowerCase();
    const pkg = packages.find(
      (candidate) => String(candidate.name).toLowerCase() === name && (guid === undefined || guid === ZERO_ID || candidate.guid === guid),
    );
    if (!pkg) throw notFound();
    const versions = (pkg.versions as Obj[])
      .filter((version) => specific === undefined || compareVersions(String(version.version), specific) === 0)
      .sort((a, b) => compareVersions(String(b.version), String(a.version)));
    const chosen = versions[0];
    if (!chosen) throw notFound();
    installPackage(fake, pkg, chosen);
    return undefined;
  },

  'GET /Repositories': ({ fake }) => clone(fake.db.config.PluginRepositories ?? []),

  'POST /Repositories': ({ fake, body }) => {
    const list: unknown[] = Array.isArray(body) ? body : [];
    fake.db.config.PluginRepositories = list.map((repository) => materialize(repository, ref('RepositoryInfo'), REPOSITORY_DEFAULTS) ?? null);
    return undefined;
  },

  // Backups
  'GET /Backup': ({ fake }) => fake.backups.map((backup) => clone(backup.manifest)),

  'POST /Backup/Create': ({ fake, body }) => {
    const options = (isPlainObject(body) ? materialize(body, ref('BackupOptionsDto'), BACKUP_OPTIONS_DEFAULTS) : clone(BACKUP_OPTIONS_DEFAULTS)) as Obj;
    const now = new Date();
    const stamp = compactStamp(now);
    let file = `${BACKUP_DIR}/jellyfin-backup-${stamp}.zip`;
    for (let count = 1; fake.isFile(file); count++) file = `${BACKUP_DIR}/jellyfin-backup-${stamp}-${count}.zip`;
    const manifest: Obj = {
      ServerVersion: FAKE_VERSION,
      BackupEngineVersion: '0.2.0',
      DateCreated: now.toISOString(),
      Path: file,
      Options: options,
    };
    fake.backups.push({ manifest, db: clone(fake.db) });
    fake.addPath(file, 'file', 1_048_576);
    fake.log('INF', BACKUP_SERVICE, `Backup created at ${file}`);
    return clone(manifest);
  },

  'GET /Backup/Manifest': ({ fake, query }) => {
    const backup = backupByName(fake, query.path);
    // BackupController.GetBackup answers NotFound() for a missing archive.
    if (!backup) throw notFound();
    return clone(backup.manifest);
  },

  'POST /Backup/Restore': ({ fake, body }) => {
    const backup = backupByName(fake, getCI(body, 'ArchiveFileName'));
    if (!backup) throw notFound();
    fake.log('INF', BACKUP_SERVICE, `Scheduling restore of ${String(backup.manifest.Path)} and restarting`);
    fake.scheduleRestart(clone(backup.db) as typeof fake.db);
    return undefined;
  },

  // Branding
  'GET /Branding/Configuration': ({ fake }) => {
    const branding: Obj = fake.db.named.branding ?? {};
    return {
      LoginDisclaimer: branding.LoginDisclaimer,
      CustomCss: branding.CustomCss,
      SplashscreenEnabled: branding.SplashscreenEnabled === true,
    };
  },
};
