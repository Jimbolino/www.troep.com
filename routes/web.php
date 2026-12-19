<?php

declare(strict_types=1);

use App\Http\Controllers\ContactController;
use App\Http\Controllers\DebugController;
use App\Http\Controllers\DecryptNavicatController;
use App\Http\Controllers\FileListController;
use App\Http\Controllers\IndexController;
use App\Http\Controllers\IpController;
use App\Http\Controllers\Meuktracker\Meuktracker;
use App\Http\Controllers\Meuktracker\Office;
use App\Http\Controllers\PostcodeCheck;
use App\Http\Controllers\ProxyController;
use App\Http\Controllers\SpotifyController;
use App\Http\Controllers\StartpageController;
use App\Http\Controllers\ThaMusicController;
use App\Http\Controllers\TimeController;
use App\Http\Controllers\ViewSourceController;
use Illuminate\Support\Facades\Route;

Route::get('/', [IndexController::class, 'index']);
Route::get('mailmij.php', [ContactController::class, 'show'])->middleware('csrf');
Route::post('mailmij.php', [ContactController::class, 'send'])->middleware('csrf');
Route::get('tools/time.php', [TimeController::class, 'show']);
Route::get('ip', [IpController::class, 'show']);
Route::any('tools/viewsource.php', [ViewSourceController::class, 'show']);
Route::get('startpage.php', [StartpageController::class, 'show']);

// the radio page: browsers check for a newer copy on every load (a cheap 304 when unchanged), so
// a normal reload never mixes a new page with old cached scripts
Route::middleware('cache.headers:public;no_cache')->group(static function (): void {
    Route::get('tha-music.htm', [ProxyController::class, 'get']);
    Route::get('tha-music.json', [ThaMusicController::class, 'json']);
    Route::get('tha-music/{file}', [ProxyController::class, 'get'])->where('file', '[a-z]+\.js');
});

// cacheable routes
Route::middleware('cache.headers:public;max_age=3600')->group(static function (): void {
    Route::get('linux.htm', [ProxyController::class, 'get']);
    Route::get('bookmarks.htm', [ProxyController::class, 'get']);
    Route::get('adblock-radio-privacy.htm', [ProxyController::class, 'get']);
    Route::get('images/{file}', [ProxyController::class, 'get'])->where('file', '.*');

    Route::get('troep', [FileListController::class, 'index']);
    Route::get('troep/{file}', [FileListController::class, 'show'])->where('file', '.*');

    Route::get('navicat', [DecryptNavicatController::class, 'show']);
    Route::get('navicat/decrypt/{version}/{password}', [DecryptNavicatController::class, 'decrypt']);

    Route::get('meuktracker', [Meuktracker::class, 'index']);
    Route::get('meuktracker/office', [Office::class, 'show']);

    Route::get('postcode', [PostcodeCheck::class, 'show']);
    Route::get('postcode/{postcode}/{number}/{extension?}', [PostcodeCheck::class, 'check']);

    Route::redirect('setup', 'setup.html');
    Route::get('setup.html', [ProxyController::class, 'get']);

    Route::get('passwordsgenerator.html', [ProxyController::class, 'get']);

    Route::get('belasting.html', [ProxyController::class, 'get']);

    Route::get('yt.html', [ProxyController::class, 'get']);

    Route::apiResource('spotify', SpotifyController::class);
});

Route::get('debug', [DebugController::class, 'get']);
Route::get('debug/config', [DebugController::class, 'config']);
Route::get('debug/cookie', [DebugController::class, 'cookie']);
Route::get('debug/phpinfo', [DebugController::class, 'phpinfo']);
Route::get('debug/request', [DebugController::class, 'request']);
Route::get('debug/server', [DebugController::class, 'server']);
